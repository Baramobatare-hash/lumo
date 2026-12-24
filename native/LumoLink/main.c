// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL
// LumoLink — управление PS5 по домашней сети через Remote Play. Отдельная программа под AGPL-3.0,
// построена на библиотеке chiaki-ng (https://github.com/streetpea/chiaki-ng). Видео и звук не принимает.
//
// Команды (stdin, поля через пробел):
//   find [ip]                          найти консоли
//   regist <ip> <account_id> <код>     привязать (account_id — base64, 8 байт)
//   connect <ip> <regist_key> <rp_key> подключиться (ключи — hex, приходят после привязки)
//   wake <ip> <regist_key>             разбудить из режима покоя
//   s lx ly rx ry l2 r2 mask           состояние геймпада, как у LumoPad (стики ±1000, вверх — плюс)
//   pin <цифры>                        пароль входа на консоль
//   stop
// Ответы (stdout, поля через TAB):
//   hello | host ip state id name | found | registered regist_key rp_key mac name | regist-failed текст
//   connected | pin 0|1 | quit код текст | log уровень текст
#include <chiaki/session.h>
#include <chiaki/regist.h>
#include <chiaki/discovery.h>
#include <chiaki/base64.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#ifdef _WIN32
#include <winsock2.h>
#include <iphlpapi.h>
#include <windows.h>
#else
#include <unistd.h>
#include <time.h>
#include <arpa/inet.h>
#endif

static ChiakiMutex out_mutex, state_mutex;
static ChiakiLog logger;
static ChiakiSession session;
static bool session_alive = false;            // память сессии занята
static volatile bool session_connected = false;
static uint64_t last_input_ms = 0;
static bool neutral = true, quitting = false;

static uint64_t now_ms(void)
{
#ifdef _WIN32
	return GetTickCount64();
#else
	struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (uint64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
#endif
}
static void sleep_ms(int ms)
{
#ifdef _WIN32
	Sleep(ms);
#else
	usleep(ms * 1000);
#endif
}

static void say(const char *fmt, ...)
{
	char buf[2048]; va_list ap;
	va_start(ap, fmt); vsnprintf(buf, sizeof(buf), fmt, ap); va_end(ap);
	for(char *c = buf; *c; c++) if(*c == '\n' || *c == '\r') *c = ' ';
	chiaki_mutex_lock(&out_mutex);
	fputs(buf, stdout); fputc('\n', stdout); fflush(stdout);
	chiaki_mutex_unlock(&out_mutex);
}

static void on_log(ChiakiLogLevel level, const char *msg, void *user) { say("log\t%c\t%s", chiaki_log_level_char(level), msg); }

static void to_hex(char *out, const uint8_t *b, size_t n) { for(size_t i = 0; i < n; i++) sprintf(out + i * 2, "%02x", b[i]); out[n * 2] = 0; }
static bool from_hex(uint8_t *out, size_t n, const char *s)
{
	if(!s || strlen(s) != n * 2) return false;
	for(size_t i = 0; i < n; i++) { unsigned v; if(sscanf(s + i * 2, "%2x", &v) != 1) return false; out[i] = (uint8_t)v; }
	return true;
}

/* ---------- Поиск ---------- */
static void on_host(ChiakiDiscoveryHost *h, void *user)
{
	if(!chiaki_discovery_host_is_ps5(h)) return;
	say("host\t%s\t%s\t%s\t%s", h->host_addr ? h->host_addr : "", chiaki_discovery_host_state_string(h->state),
		h->host_id ? h->host_id : "", h->host_name ? h->host_name : "PS5");
}

static void send_search(ChiakiDiscovery *d, uint32_t addr_be)
{
	struct sockaddr_in a = { 0 };
	a.sin_family = AF_INET; a.sin_addr.s_addr = addr_be; a.sin_port = htons(CHIAKI_DISCOVERY_PORT_PS5);
	ChiakiDiscoveryPacket p = { 0 };
	p.cmd = CHIAKI_DISCOVERY_CMD_SRCH; p.protocol_version = CHIAKI_DISCOVERY_PROTOCOL_VERSION_PS5;
	chiaki_discovery_send(d, &p, (struct sockaddr *)&a, sizeof(a));
}

static void cmd_find(const char *ip)
{
	ChiakiDiscovery d; ChiakiDiscoveryThread t;
	if(chiaki_discovery_init(&d, &logger, AF_INET) != CHIAKI_ERR_SUCCESS) { say("found"); return; }
	if(chiaki_discovery_thread_start(&t, &d, on_host, NULL) == CHIAKI_ERR_SUCCESS)
	{
		for(int k = 0; k < 3; k++)
		{
			if(ip) send_search(&d, inet_addr(ip));
			else
			{
				send_search(&d, 0xffffffffu);
#ifdef _WIN32
				// При включённом VPN общий широковещательный адрес может уйти в туннель — пробуем каждую сеть отдельно
				ULONG size = 0; GetIpAddrTable(NULL, &size, FALSE);
				MIB_IPADDRTABLE *tab = malloc(size);
				if(tab && GetIpAddrTable(tab, &size, FALSE) == NO_ERROR)
					for(DWORD i = 0; i < tab->dwNumEntries; i++)
					{
						DWORD a = tab->table[i].dwAddr, m = tab->table[i].dwMask;
						if(a && (a & 0xff) != 127 && m && m != 0xffffffffu) send_search(&d, (a & m) | ~m);
					}
				free(tab);
#endif
			}
			sleep_ms(500);
		}
		chiaki_discovery_thread_stop(&t);
	}
	chiaki_discovery_fini(&d);
	say("found");
}

/* ---------- Привязка ---------- */
static volatile int regist_done;
static void on_regist(ChiakiRegistEvent *e, void *user)
{
	if(e->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_SUCCESS)
	{
		ChiakiRegisteredHost *h = e->registered_host;
		char rk[64], key[64], mac[16];
		to_hex(rk, (uint8_t *)h->rp_regist_key, sizeof(h->rp_regist_key)); to_hex(key, h->rp_key, sizeof(h->rp_key)); to_hex(mac, h->server_mac, 6);
		say("registered\t%s\t%s\t%s\t%s", rk, key, mac, h->server_nickname);
	}
	else say("regist-failed\tконсоль не приняла код");
	regist_done = 1;
}

static void cmd_regist(const char *ip, const char *account, const char *pin)
{
	ChiakiRegistInfo info = { 0 };
	size_t n = sizeof(info.psn_account_id);
	if(!ip || !account || !pin || chiaki_base64_decode(account, strlen(account), info.psn_account_id, &n) != CHIAKI_ERR_SUCCESS || n != 8)
	{ say("regist-failed\tневерный номер аккаунта"); return; }
	info.target = CHIAKI_TARGET_PS5_1; info.host = ip; info.pin = (uint32_t)strtoul(pin, NULL, 10);
	ChiakiRegist r; regist_done = 0;
	if(chiaki_regist_start(&r, &logger, &info, on_regist, NULL) != CHIAKI_ERR_SUCCESS) { say("regist-failed\tне удалось начать"); return; }
	chiaki_regist_fini(&r); // дожидается завершения потока
	if(!regist_done) say("regist-failed\tпрервано");
}

/* ---------- Сессия ---------- */
static bool on_video(uint8_t *buf, size_t size, int32_t lost, bool recovered, void *user) { return true; }

static void on_event(ChiakiEvent *e, void *user)
{
	switch(e->type)
	{
		case CHIAKI_EVENT_CONNECTED: session_connected = true; say("connected"); break;
		case CHIAKI_EVENT_LOGIN_PIN_REQUEST: say("pin\t%d", e->login_pin_request.pin_incorrect ? 1 : 0); break;
		case CHIAKI_EVENT_QUIT:
			session_connected = false;
			say("quit\t%d\t%s%s%s", (int)e->quit.reason, chiaki_quit_reason_string(e->quit.reason), e->quit.reason_str ? ": " : "", e->quit.reason_str ? e->quit.reason_str : "");
			break;
		default: break;
	}
}

static void session_end(void)
{
	if(!session_alive) return;
	chiaki_session_stop(&session);
	chiaki_session_join(&session);
	chiaki_mutex_lock(&state_mutex);
	session_connected = false;
	session_alive = false;
	chiaki_session_fini(&session);
	chiaki_mutex_unlock(&state_mutex);
}

static void cmd_connect(const char *ip, const char *regist_key, const char *rp_key)
{
	session_end();
	ChiakiConnectInfo ci = { 0 };
	if(!ip || !from_hex((uint8_t *)ci.regist_key, sizeof(ci.regist_key), regist_key) || !from_hex(ci.morning, sizeof(ci.morning), rp_key))
	{ say("quit\t-1\tнеполные данные привязки"); return; }
	ci.ps5 = true; ci.host = ip;
	chiaki_connect_video_profile_preset(&ci.video_profile, CHIAKI_VIDEO_RESOLUTION_PRESET_360p, CHIAKI_VIDEO_FPS_PRESET_30);
	ci.video_profile.codec = CHIAKI_CODEC_H265;
	ci.video_profile_auto_downgrade = true;
	ci.audio_video_disabled = CHIAKI_AUDIO_VIDEO_DISABLED;
	ci.packet_loss_max = 0.05;
	ChiakiErrorCode err = chiaki_session_init(&session, &ci, &logger);
	if(err != CHIAKI_ERR_SUCCESS) { say("quit\t-1\t%s", chiaki_error_string(err)); return; }
	chiaki_session_set_event_cb(&session, on_event, NULL);
	chiaki_session_set_video_sample_cb(&session, on_video, NULL);
	err = chiaki_session_start(&session);
	if(err != CHIAKI_ERR_SUCCESS) { chiaki_session_fini(&session); say("quit\t-1\t%s", chiaki_error_string(err)); return; }
	session_alive = true;
}

static const uint32_t MAP[16] = {
	CHIAKI_CONTROLLER_BUTTON_CROSS, CHIAKI_CONTROLLER_BUTTON_MOON, CHIAKI_CONTROLLER_BUTTON_BOX, CHIAKI_CONTROLLER_BUTTON_PYRAMID,
	CHIAKI_CONTROLLER_BUTTON_L1, CHIAKI_CONTROLLER_BUTTON_R1, CHIAKI_CONTROLLER_BUTTON_L3, CHIAKI_CONTROLLER_BUTTON_R3,
	CHIAKI_CONTROLLER_BUTTON_SHARE, CHIAKI_CONTROLLER_BUTTON_OPTIONS, CHIAKI_CONTROLLER_BUTTON_PS, CHIAKI_CONTROLLER_BUTTON_TOUCHPAD,
	CHIAKI_CONTROLLER_BUTTON_DPAD_UP, CHIAKI_CONTROLLER_BUTTON_DPAD_DOWN, CHIAKI_CONTROLLER_BUTTON_DPAD_LEFT, CHIAKI_CONTROLLER_BUTTON_DPAD_RIGHT };

static int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

static void send_state(const int a[7])
{
	ChiakiControllerState s;
	chiaki_controller_state_set_idle(&s);
	for(int i = 0; i < 16; i++) if(a[6] >> i & 1) s.buttons |= MAP[i];
	// Вниз — плюс, как у настоящего геймпада
	s.left_x = (int16_t)(clampi(a[0], -1000, 1000) * 32767 / 1000); s.left_y = (int16_t)(-clampi(a[1], -1000, 1000) * 32767 / 1000);
	s.right_x = (int16_t)(clampi(a[2], -1000, 1000) * 32767 / 1000); s.right_y = (int16_t)(-clampi(a[3], -1000, 1000) * 32767 / 1000);
	s.l2_state = (uint8_t)clampi(a[4], 0, 255); s.r2_state = (uint8_t)clampi(a[5], 0, 255);
	chiaki_mutex_lock(&state_mutex);
	if(session_alive && session_connected) chiaki_session_set_controller_state(&session, &s);
	chiaki_mutex_unlock(&state_mutex);
}

// Страховка от «залипших» кнопок: Lumo молчит дольше 0,4 с — отпускаем всё
static void *guard(void *user)
{
	static const int zero[7] = { 0 };
	while(!quitting)
	{
		sleep_ms(100);
		if(!neutral && now_ms() - last_input_ms > 400) { neutral = true; send_state(zero); }
	}
	return NULL;
}

int main(void)
{
	chiaki_mutex_init(&out_mutex, false); chiaki_mutex_init(&state_mutex, false);
	chiaki_log_init(&logger, CHIAKI_LOG_ERROR | CHIAKI_LOG_WARNING | CHIAKI_LOG_INFO, on_log, NULL);
	if(chiaki_lib_init() != CHIAKI_ERR_SUCCESS) { say("quit\t-1\tсеть недоступна"); return 1; }
	ChiakiThread g; chiaki_thread_create(&g, guard, NULL);
	say("hello");
	char line[1024];
	while(fgets(line, sizeof(line), stdin))
	{
		char *p[9] = { 0 }; int n = 0;
		for(char *t = strtok(line, " \r\n"); t && n < 9; t = strtok(NULL, " \r\n")) p[n++] = t;
		if(!n) continue;
		if(!strcmp(p[0], "s") && n >= 8)
		{
			int a[7]; for(int i = 0; i < 7; i++) a[i] = atoi(p[i + 1]);
			last_input_ms = now_ms(); neutral = false; send_state(a);
		}
		else if(!strcmp(p[0], "find")) cmd_find(p[1]);
		else if(!strcmp(p[0], "regist")) cmd_regist(p[1], p[2], p[3]);
		else if(!strcmp(p[0], "connect")) cmd_connect(p[1], p[2], p[3]);
		else if(!strcmp(p[0], "pin") && n > 1 && session_alive) chiaki_session_set_login_pin(&session, (const uint8_t *)p[1], strlen(p[1]));
		else if(!strcmp(p[0], "wake") && n > 2)
		{
			// Ключ привязки — текст из hex-цифр, дополненный нулями
			uint8_t rk[17] = { 0 };
			if(from_hex(rk, 16, p[2])) chiaki_discovery_wakeup(&logger, NULL, p[1], strtoull((char *)rk, NULL, 16), true);
		}
		else if(!strcmp(p[0], "bed"))
		{
			bool ok = session_alive && session_connected && chiaki_session_goto_bed(&session) == CHIAKI_ERR_SUCCESS;
			say("bed\t%d", ok ? 1 : 0);
		}
		else if(!strcmp(p[0], "stop")) session_end();
	}
	session_end();
	quitting = true;
	chiaki_thread_join(&g, NULL);
	return 0;
}

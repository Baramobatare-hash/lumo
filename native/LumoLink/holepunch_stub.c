// SPDX-License-Identifier: LicenseRef-AGPL-3.0-only-OpenSSL
// Lumo подключается к консоли только в домашней сети, поэтому подключение через интернет (holepunch.c и его
// зависимости: curl, json-c, miniupnpc, libevent) убрано. Сессия без holepunch_session эти функции не вызывает.
#ifndef _WIN32
#include <netinet/in.h>
#endif
#include <chiaki/remote/holepunch.h>
#include <string.h>
CHIAKI_EXPORT ChiakiHolepunchRegistInfo chiaki_get_regist_info(ChiakiHolepunchSession s) { ChiakiHolepunchRegistInfo i; memset(&i, 0, sizeof(i)); return i; }
CHIAKI_EXPORT void chiaki_get_ps_selected_addr(ChiakiHolepunchSession s, char *ip) { ip[0] = 0; }
CHIAKI_EXPORT uint16_t chiaki_get_ps_ctrl_port(ChiakiHolepunchSession s) { return 0; }
CHIAKI_EXPORT chiaki_socket_t *chiaki_get_holepunch_sock(ChiakiHolepunchSession s, ChiakiHolepunchPortType t) { return NULL; }
CHIAKI_EXPORT ChiakiErrorCode chiaki_holepunch_session_punch_hole(ChiakiHolepunchSession s, ChiakiHolepunchPortType t) { return CHIAKI_ERR_UNKNOWN; }
CHIAKI_EXPORT void chiaki_holepunch_session_fini(ChiakiHolepunchSession s) { }
CHIAKI_EXPORT ChiakiErrorCode holepunch_session_create_offer(ChiakiHolepunchSession s) { return CHIAKI_ERR_UNKNOWN; }

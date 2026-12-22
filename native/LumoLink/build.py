"""Сборка LumoLink. Нужен Python и пакет ziglang (компилятор C): python -m pip install ziglang==0.17.1
   python build.py [куда\\LumoLink.exe] [цель zig, по умолчанию x86_64-windows-gnu]"""
import glob, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
for _s in (sys.stdout, sys.stderr): _s.reconfigure(encoding='utf-8', errors='replace')  # на сервере сборки консоль не в UTF-8
here = os.path.dirname(os.path.abspath(__file__))
out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, 'bin', 'LumoLink.exe'))
target = sys.argv[2] if len(sys.argv) > 2 else 'x86_64-windows-gnu'
obj = os.path.join(here, 'obj', target)
os.makedirs(obj, exist_ok=True); os.makedirs(os.path.dirname(out), exist_ok=True)
D = lambda *p: os.path.join(here, *p)
src = [D('main.c'), D('holepunch_stub.c')]
for g in ('chiaki/src/*.c', 'chiaki/src/remote/*.c', 'chiaki/proto/*.c', 'deps/nanopb/*.c', 'deps/gf-complete/src/*.c', 'deps/jerasure/src/*.c', 'deps/mbedtls/library/*.c'):
    src += sorted(glob.glob(D(*g.split('/'))))
inc = ['chiaki/include', 'chiaki/src', 'chiaki/proto', 'deps/nanopb', 'deps/gf-complete/include', 'deps/jerasure/include', 'deps/mbedtls/include', 'deps/mbedtls/library']
flags = ['-target', target, '-mcpu=x86_64_v2', '-O2', '-w', '-fno-sanitize=undefined', '-DCHIAKI_LIB_ENABLE_MBEDTLS=1', '-DPB_C99_STATIC_ASSERT']
if 'windows' in target: flags += ['-D_WIN32_WINNT=0x0A00', '-DWIN32_LEAN_AND_MEAN']
else: flags += ['-D_GNU_SOURCE']
flags += ['-I' + D(*i.split('/')) for i in inc]
zig = [sys.executable, '-m', 'ziglang', 'cc']
def cc(f):
    o = os.path.join(obj, os.path.relpath(f, here).replace(os.sep, '_') + '.o')
    if os.path.exists(o) and os.path.getmtime(o) > os.path.getmtime(f): return o, 0, ''
    r = subprocess.run(zig + flags + ['-c', f, '-o', o], capture_output=True, text=True, encoding='utf-8', errors='replace')
    return o, r.returncode, r.stderr
with ThreadPoolExecutor(os.cpu_count() or 2) as ex: res = list(ex.map(cc, src))
bad = [(f, r[2]) for f, r in zip(src, res) if r[1]]
for f, e in bad: print('ОШИБКА', os.path.relpath(f, here), e[:1500], file=sys.stderr)
if bad: sys.exit(1)
libs = ['-lws2_32', '-lwsock32', '-lbcrypt', '-liphlpapi', '-ladvapi32', '-lcrypt32'] if 'windows' in target else ['-lpthread', '-lm']
rsp = os.path.join(obj, 'link.rsp')
with open(rsp, 'w', encoding='utf-8') as f: f.write('\n'.join('"' + r[0].replace('\\', '/') + '"' for r in res))
r = subprocess.run(zig + ['-target', target, '-s', '-o', out, '@' + rsp] + libs)
if r.returncode: sys.exit(r.returncode)
print('готово:', out, os.path.getsize(out) // 1024, 'КБ')

# LumoLink

Отдельная программа, которая передаёт нажатия в PS5 по домашней сети через Remote Play. Lumo запускает её и общается через stdin/stdout.

- Лицензия: **AGPL-3.0 с исключением для OpenSSL** (файлы `COPYING` и `AGPL-3.0-only-OpenSSL.txt`). Остальная Lumo — под MIT.
- `chiaki/` — библиотека из [chiaki-ng](https://github.com/streetpea/chiaki-ng), коммит `75b46121e5dc667fad7de253c823a439a94b1316`.
- `deps/` — nanopb, gf-complete, jerasure, Mbed TLS 2.28.10, у каждой своя лицензия в папке.

Что изменено в библиотеке:
- убрано подключение через интернет (`holepunch_stub.c`), Opus и проверка сертификатов `aia`;
- `rpcrypt.c`: буфер HMAC-SHA256 в ветке Mbed TLS был 16 байт вместо 32;
- `ecdh.c`: загруженный ключ больше не заменяется случайным, генератор не обращается к уничтоженному источнику энтропии.

Сборка: `python -m pip install ziglang==0.17.1`, затем `python build.py`.

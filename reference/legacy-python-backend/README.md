# AIO Screen — прослойка/агрегатор для экрана СЖО Raidmax LM240

Своя замена фирменному приложению «RAIDMAX LM» для экрана помпы СЖО Raidmax
LM240 (и white-label клонов на Allwinner F1C200s + Tina Linux). Но не просто
«показать картинку», а **агрегатор**: программа собирает контекст системы
(активное окно, играющий трек, CPU/GPU/память, аудио) и собирает из него
кадры — с маскотом, визуализатором, датчиками — и выводит на экран.

Работает в трёх режимах: **CLI**, **GUI** и как **TCP-прослойка** (сервер,
которому любая программа может слать JSON-команды).

## Железо (кратко)

Экран — мини-ПК на SoC Allwinner F1C200s (ARM9), прошивка «Smart Monitor
v0.0.2». Связь с ПК — USB CDC ACM (обычно COM3, VID 1F3A). Кадр передаётся
как H.264 (Baseline 320×320), SPS+PPS+IDR в одном пакете = ключевой кадр.
Экран гаснет, когда поток останавливается, поэтому картинку держим в цикле.
Полное описание протокола — в `aio_screen/protocol.py` и в README-прошлой
версии (`dev/`).

## Установка

```
uv pip install --python .venv/Scripts/python.exe pillow psutil numpy pyserial
```

Нужен `ffmpeg` с libx264 — берётся автоматически из `C:\Program Files (x86)\My
Program\ffmpeg.exe`, из PATH, или задай `AIO_FFMPEG`.

## Быстрый старт

```
# CLI
.venv\Scripts\python.exe aio_cli.py clock                 # часы на экране
.venv\Scripts\python.exe aio_cli.py scene music            # музыкальный визуализатор
.venv\Scripts\python.exe aio_cli.py mascot gun             # маскот в позе
.venv\Scripts\python.exe aio_cli.py text "Hello" --color "#22d3ee"

# GUI
.venv\Scripts\python.exe aio_gui.py

# TCP-прослойка (сервер)
.venv\Scripts\python.exe aio_cli.py serve
```

Есть ярлыки: `aio.bat` (CLI), `aio_gui.bat`, `aio_serve.bat`.

## Архитектура (слои)

```
aio_screen/
  protocol.py    проводной протокол + парсер H.264
  ffmpeg.py      кодирование кадров в H.264-ключевые кадры
  device.py      серийный транспорт (открыть/init/яркость/запросы)
  render.py      PIL-композитор: текст, фигуры, gauge, bar, маски, сцены
  mascot.py      процедурный маскот (позы: idle/glasses/gun/coding/music/…)
  visualizer.py  аудио-визуализаторы (спектр/радиальный/волна/кольцо)
  context.py     контекст системы: активное окно, CPU/GPU/mem, now-playing
  audio.py       источники звука (SimulatedAudio + LoopbackAudio)
  sources.py     источники контента (image/video/text/clock/scene)
  engine.py      движок стриминга (владеет портом, качает кадры)
  scenes.py      пресеты раскладок (clock/music/game/coding/sensors)
  server.py      локальный TCP-сервер (JSON-команды)
  cli.py         интерфейс командной строки
  gui.py         tkinter-интерфейс
```

«Прослойка» — это `engine` + `server`: движок владеет COM-портом (одновременно
его может держать только один процесс), а всё остальное (CLI/GUI/твои скрипты)
говорит с ним через единый API или TCP.

## CLI

```
aio <команда> [--fps N] [--duration сек] [--brightness 0-255]

  image <файл>          показать картинку
  video <файл>          видео/gif (--loop)
  text <текст>          текст (--size --color --bg)
  mascot [поза]         маскот (idle glasses gun coding music happy alert angry)
  clock                 часы
  scene <имя>           пресет (clock music game coding sensors)
  scene-file <json>     своя раскладка из JSON-спека
  gauge --label --value  датчик-демо
  brightness <0-255>    яркость
  blank                 погасить
  info                  прошивка + разрешение
  serve                 запустить TCP-сервер
  send '<json>'         послать команду серверу
  list-scenes           список пресетов

  --attach              обращаться к запущенному серверу вместо порта
  --port COM3           выбрать порт (по умолчанию авто-поиск по VID 1F3A)
```

## TCP-прослойка (JSON-команды)

Сервер слушает `127.0.0.1:8848`, по строке JSON на запрос — строка JSON в ответ.

```json
{"cmd":"show_image","path":"C:\\img.png"}
{"cmd":"show_video","path":"C:\\clip.mp4","fps":12}
{"cmd":"show_text","text":"hi","size":40,"color":"#22d3ee"}
{"cmd":"show_mascot","pose":"gun","palette":"neon"}
{"cmd":"show_clock"}
{"cmd":"show_scene","name":"music"}
{"cmd":"show_scene","spec":{...}}
{"cmd":"gauge","label":"CPU","value":65,"max":100,"color":"#00ff88"}
{"cmd":"brightness","value":100}
{"cmd":"blank"}
{"cmd":"info"}
{"cmd":"status"}
```

Из любого языка — открыл сокет, послал `{"cmd":"gauge","label":"CPU","value":73}\n`,
прочитал ответ. Из Python удобно:

```python
from aio_screen.server import send_cmd
send_cmd({"cmd": "gauge", "label": "GPU", "value": 42, "color": "#a78bfa"})
```

## Своя раскладка (scene spec)

`render_scene(spec)` собирает кадр из слоёв — фон + image/mask/text/gauge/bar/
rect/ellipse/line/mascot. Пример:

```json
{
  "background": {"type": "color", "value": "#0a0a0f"},
  "layers": [
    {"type": "gauge", "x": 160, "y": 140, "radius": 100, "value": 65,
     "vmax": 100, "color": "#00ff88", "label": "CPU"},
    {"type": "text", "text": "CPU Load", "x": 160, "y": 262, "size": 24},
    {"type": "mascot", "pose": "idle", "x": 160, "y": 30, "scale": 0.4}
  ]
}
```

В тексте поддерживаются подстановки `{имя}` (через `variables`).

## Пресет-сцены

- **clock** — большие часы + маскот.
- **music** — спектр-визуализатор + now-playing (SMTC) + маскот в наушниках.
  Звук: реальный loopback, если установлен `soundcard`, иначе симуляция.
- **game** — неоновая сетка + маскот с бластером + заголовок окна (режим
  включается, когда активное приложение — игра).
- **coding** — «редактор» с кодом + маскот за ноутбуком.
- **sensors** — CPU/GPU/память/температура.

`context.classify_app()` определяет режим по активному процессу (game/coding/
media/idle) — это точка, где можно включить автоматическое переключение сцены.

## Как расширять

- **Новая сцена** — функция `render_xxx(ctx) -> PIL.Image` + запись в `scenes.SCENES`.
- **Новая поза маскота** — ветка в `mascot.render()`, или свой PNG-спрайт.
- **Новый сигнал** — функция в `context.py` (главное: никогда не бросать).
- **Реальный звук** — `uv pip install --python .venv/Scripts/python.exe soundcard`,
  затем `audio.create_audio("loopback")`.
- **Авто-переключение сцен** — цикл, читающий `context.classify_app()` и
  вызывающий `engine.show(scenes.scene_source(...))`.

## Зависимости

- Python 3.11+, `pyserial`, `pillow`, `psutil`, `numpy` (в `.venv`).
- `ffmpeg` с libx264.
- Опционально: `soundcard` (реальный аудио-loopback), `frida` (реверс, см. `dev/`).

## dev/

Инструменты реверс-инжиниринга и тесты: `frida_capture.py`, `frida_hooks.js`,
`replay_capture.py`, `render_test.py` (рендер всех сцен в PNG), `hw_smoke.py`
(проверка на живом железе).

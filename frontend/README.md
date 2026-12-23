# Frontend

React + TypeScript + Vite: галерея тем, редактор слоёв, настройки и рендер кадра 320×320 на canvas. Команды выполняются из корня проекта:

```powershell
npm ci
npm run dev     # только браузер
npm run build   # tsc --noEmit и сборка Vite
npm run app     # приложение Tauri в режиме разработки
```

Vite использует `frontend/` как root, сборку пишет в `frontend/dist/`.

- `http://localhost:5173/` без Tauri показывает `Daemon unavailable`; это не симуляция устройства.
- `http://localhost:5173/dev-mock.html` подменяет мост Tauri хранилищем в памяти: редактор работает в браузере без демона и панели.

`Screen connected` означает обнаруженный USB-порт AIO или уже открытое демоном соединение, а не подтверждение, что кадр виден. Опрос идёт через 5 секунд после завершения предыдущего запроса. Подробнее — `../docs/IPC_CONTRACT_RU.md`.

Рендер есть в двух местах: здесь (`src/frameRenderer.ts`) и в демоне (`../daemon/src/render/`). Меняя вид слоя, меняйте оба, иначе предпросмотр разойдётся с экраном.

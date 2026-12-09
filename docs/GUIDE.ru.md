# Свой пул NAL NET: инструкция

Как за полчаса поднять собственный пул генерации видео, картинок, музыки и
текста на своих видеокартах (и картах друзей) — без облака, без оплаты и без
учётной записи NAL.

```
 ваши приложения ──HTTP──▶  хаб (этот репозиторий)  ◀──опрос── воркер (ваша карта)
 (ключ пула)                очередь · ключи · файлы ◀──опрос── воркер (карта друга)
```

Две части:

| | что это | где |
|---|---|---|
| **Хаб** | очередь задач, ключи доступа, хранение результатов. Один процесс, один файл SQLite, GPU не нужен | этот репозиторий, `ghcr.io/neural-agent-ledger/nal-net-selfhost` |
| **Воркер** | ставится на машину с видеокартой NVIDIA, сам забирает задачи у хаба | [Neural-Agent-Ledger/nal-net-worker](https://github.com/Neural-Agent-Ledger/nal-net-worker) |

Воркер ходит к хабу сам, **исходящими** запросами: на машине с картой не нужно
открывать порты. Порт нужен только хабу.

## 1. Хаб

Подойдёт любая машина, которую видят воркеры: домашний сервер, VPS за $5,
та же машина с картой.

### Вариант А — Docker (проще всего)

```bash
docker run -d --name nal-hub --restart unless-stopped \
  -p 8787:8787 -v nal-hub-data:/data \
  ghcr.io/neural-agent-ledger/nal-net-selfhost:latest

curl http://localhost:8787/health        # {"status":"ok",...}
```

Или из исходников через compose: `git clone` этого репозитория, затем
`docker compose up -d`.

### Вариант Б — без Docker

Нужен Node.js 24 или новее. `npm install` для запуска не нужен.

```bash
git clone https://github.com/Neural-Agent-Ledger/nal-net-selfhost
cd nal-net-selfhost
DATA_DIR=./data node src/server.ts
```

Windows PowerShell: `$env:DATA_DIR="./data"; node src/server.ts`.

### Адрес хаба

Если хаб стоит за обратным прокси (Caddy, nginx, Cloudflare Tunnel) или его
видят по доменному имени, задайте `PUBLIC_URL=https://hub.example.org`: из него
строятся ссылки на загрузку результатов. В Docker это
`-e PUBLIC_URL=https://hub.example.org`.

## 2. Ключ для каждой машины и каждого человека

```bash
docker exec nal-hub node src/cli.ts add "моя 4090" --priority 1
# без Docker:  DATA_DIR=./data node src/cli.ts add "моя 4090" --priority 1
```

Команда печатает ключ `nfp_...` (**он показывается один раз**) и сразу под ним —
готовую строку для запуска воркера с этим ключом, для Linux и для PowerShell.

Один и тот же ключ годится и воркеру, и приложению, которое отправляет задачи.
Удобно так: себе — ключ с `--priority 1` (ваши задачи идут первыми), друзьям —
ключи с приоритетом 0 и лимитами (`--jobs-per-day 50`).

Остальное: `cli.ts list`, `cli.ts set <id> --disabled true` (пауза),
`cli.ts rotate-key <id>`.

## 3. Воркер на машине с видеокартой

Требования: NVIDIA с драйвером 525+; видео — от 16 ГБ видеопамяти, картинки,
LLM и эмбеддинги — от 8 ГБ. Оперативной памяти от 32 ГБ, на диске ~15–25 ГБ под
одну видеомодель (больше — под несколько). Windows 10/11 или Linux x86-64,
Python 3.11, git. Mac не поддерживается: на нём нет NVIDIA.

```bash
git clone https://github.com/Neural-Agent-Ledger/nal-net-worker
cd nal-net-worker
python launcher.py install          # ставит движок WanGP, PyTorch и CUDA — долго, один раз
```

Запуск с вашим хабом (подставьте строку, которую напечатал `cli.ts add`):

Linux:

```bash
export NAL_NET_FREE_POOL_URL=https://hub.example.org
export NAL_NET_FREE_POOL_KEY=nfp_...
python launcher.py start-earn
```

Windows PowerShell:

```powershell
$env:NAL_NET_FREE_POOL_URL="https://hub.example.org"
$env:NAL_NET_FREE_POOL_KEY="nfp_..."
python launcher.py start-earn
```

`start-earn` запускает движок и агента вместе и следит за ними. Учётная запись
NAL не нужна: если задан ключ пула, воркер работает только на ваш хаб.

Модели скачиваются при первой задаче, которой они нужны (видео — 12–20 ГБ).
Скачать заранее и посмотреть, что стоит: `python launcher_ui.py` → «Manage Models»
или панель в браузере: `python launcher_gui.py`.

Проверка: `GET /api/models` у хаба показывает модели, которые объявили
подключённые воркеры, и сколько воркеров онлайн.

## 4. Отправить задачу

```bash
KEY=nfp_...
HUB=https://hub.example.org

# картинка
curl -X POST $HUB/api/jobs -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{"model":"z-image-turbo","model_class":"image_gen","params":{"prompt":"рыжая лиса в снегу"}}'

# ждать результат (до 25 с за запрос; повторять, пока не completed)
curl "$HUB/api/jobs/<id>?wait=25" -H "Authorization: Bearer $KEY"

# чат — любым клиентом OpenAI, base_url = $HUB/v1
curl $HUB/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{"model":"qwen3","messages":[{"role":"user","content":"привет"}]}'
```

Готовая задача содержит ссылку на файл результата. Файлы хранятся
`KEEP_FINISHED_DAYS` дней (по умолчанию 7).

## Если что-то не так

| симптом | причина |
|---|---|
| задача висит в `queued` | нет воркера с этой моделью: смотрите `GET /api/models` |
| воркер пишет `401` | ключ неверный или повёрнут (`rotate-key`) |
| воркер пишет `403` | ключ на паузе (`set <id> --disabled false`) |
| `429` при отправке | сработал лимит ключа; в ответе — какой и `Retry-After` |
| первая видео-задача «зависла» на 0 % | движок качает модель (десятки ГБ): смотрите лог воркера |
| результат не скачивается из-за прокси | не задан `PUBLIC_URL` |

## Лицензии — коротко

- **Хаб** — PolyForm Noncommercial 1.0.0: бесплатно для себя, друзей, клуба,
  учёбы, исследований и некоммерческих организаций. Продавать доступ — только
  по отдельной лицензии NAL.
- **Воркер** — Apache-2.0.
- **Движок WanGP** внутри воркера — WanGP Community License 2.0: бесплатно на
  своих машинах, дома и на работе; платный хостинг и перепродажа доступа к нему
  требуют письменной лицензии его автора.

Получать деньги за работу карты можно только в сети NAL NET
([nal.digital](https://nal.digital)); свой пул — бесплатный и некоммерческий.

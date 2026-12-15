# Spins

Личная статистика Spotify (как stats.fm) с переназначением слитых треков настоящим артистам.

- Обзор, топ треков/артистов/альбомов за 4 недели, 6 месяцев, год, всё время и по годам.
- Импорт расширенной истории из выгрузки данных Spotify (zip или `Streaming_History_Audio_*.json`).
- Правила: «этот трек → артист(ы)» или «все треки аккаунта → артист(ы)», с переименованием трека.
- Фоновый сбор: Netlify-функция `spins-cron` каждые 15 минут забирает recently-played для всех подключённых аккаунтов.
- Синхронизация между устройствами через Supabase (проект Woody, таблицы `spins_*`, вход аккаунтом Woody).

## Настройка
1. Supabase (проект Woody) → SQL Editor → выполнить `supabase.sql`.
2. Netlify → Site configuration → Environment variables → `SUPABASE_SERVICE_ROLE_KEY` = service_role ключ из Supabase → Project Settings → API Keys. После этого Redeploy.
3. Spotify Dashboard → Create app → Redirect URI = адрес сайта со слэшем на конце, Web API. Client ID вставить в Настройках приложения.

Локально: `python -m http.server 5176 --bind 127.0.0.1` и открыть http://127.0.0.1:5176 (функции `/api/sync` локально не работают).
После изменений в интерфейсе поднимай `VERSION` в `sw.js`.

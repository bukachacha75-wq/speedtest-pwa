/* ============================================================
   app.js — замер скорости интернета через сеть Cloudflare.

   Схема замера:
     1. пинг/джиттер  — несколько коротких запросов подряд;
     2. скачивание    — 8 параллельных потоков, каждый тянет один
                        ответ (8 МиБ) и обрывается на дедлайне или на
                        лимите трафика. Запросы не переоткрываются,
                        поэтому нет пауз между ними;
     3. отдача        — 6 потоков, каждый отправляет куски тела
                        подряд, пока не выйдет время или лимит.

   Трафик одного прогона ограничен. Байт хватает примерно на 6 секунд,
   но не больше 350 МиБ вниз и 80 МиБ вверх. На очень быстром канале
   окно кончается раньше — по лимиту трафика.

   Потоки разложены по четырём хостам Cloudflare (t0…t3): у каждого
   своё соединение, иначе всё идёт по одному HTTP/2-соединению.

   Методика — как у эталона (speedtest):
     • первые миллисекунды (разгон TLS и окна TCP) в расчёт не идут;
       их длина зависит от пинга — на медленном канале окно TCP растёт
       медленно, и фиксированной секунды мало;
     • число потоков растёт с пингом: на 250 мс в пути много данных
       (BDP), и малое число потоков канал не заполняет;
     • если к концу окна скорость всё ещё растёт, окно один раз
       продлевается на 3 секунды;
     • скорость = все байты за устойчивое окно / время окна.
   Итог можно проверить: под плитками видно, сколько мегабайт
   принято и за сколько секунд.
   ============================================================ */

(function () {
  'use strict';

  var CFG = window.SPEED_ENDPOINTS.cloudflare;
  var HISTORY_KEY = 'speed.history.v2';
  var HISTORY_MAX = 5;

  var BUDGET = {
    latency: 2500,   // мс на все пинги
    download: 6500,  // мс на скачивание
    upload: 6000     // мс на отдачу
  };
  // Лимит трафика на один прогон: скачивание и отдача останавливаются,
  // когда байты кончились, даже если время окна ещё не вышло.
  // Предел подстраивается под скорость: байт хватает на ~6 секунд,
  // но не больше потолка.
  var DOWN_BUDGET = 350 * 1024 * 1024;
  var UP_BUDGET = 80 * 1024 * 1024;
  var DOWN_BUDGET_MIN = 64 * 1024 * 1024;
  var UP_BUDGET_MIN = 24 * 1024 * 1024;
  var BUDGET_SECS = 6.5;      // на сколько секунд должно хватить байт
  // Продление окна: канал на LTE разгоняется дольше фиксированного окна.
  var EXTEND_MS = 3000;      // сколько добавить, если скорость ещё растёт
  var EXTEND_AT = 0.7;       // проверка в этой доле окна после разгона
  var RISE_LIMIT = 1.12;     // рост больше 12% — окно продлеваем
  var RISE_WINDOW_MS = 2000; // за какое время смотрим рост
  var REQ_TIMEOUT = 6000;      // один запрос пинга не дольше
  // Скачивание: один запрос на поток, обрываем на дедлайне или на лимите.
  // 8 МиБ: файл успевает прийти несколько раз за окно, а один обрыв
  // связи стоит мало.
  var DOWN_CHUNK = 8 * 1024 * 1024;
  // Отдача: кусок тела, который отправляем, пока не выйдет время.
  var UPLOAD_CHUNK = 2 * 1024 * 1024;
  // Разгон соединения не считаем — иначе цифры занижены.
  var WARMUP_MIN_MS = 1000;
  var WARMUP_RTT = 6;       // медленное соединение разгоняется за ~6 RTT
  var WARMUP_SHARE = 0.35;  // но не больше 35% окна

  /** Сколько миллисекунд в начале окна не считать. На LTE с пингом
      250 мс окно TCP растёт медленно, и 1 секунды мало: за неё
      проходит всего 4 обмена, канал ещё не заполнен. */
  function warmupMs(duration, ping) {
    var want = Math.max(WARMUP_MIN_MS, WARMUP_RTT * (ping || 0));
    return Math.min(want, duration * WARMUP_SHARE);
  }

  /** Число потоков от пинга. На высоком пинге в сети «в пути»
      больше данных (BDP), и прежнее число потоков канал не держит.
      Поэтому потоков тем больше, чем выше пинг: как у speedtest. */
  function streamsFor(base, ping, max) {
    if (!ping || !isFinite(ping)) return base;
    return Math.min(max, Math.max(base, Math.ceil(ping / 28)));
  }

  /** Скорость по точкам «время — байты» за последние ms миллисекунд. */
  function recentRate(samples, ms) {
    if (samples.length < 2) return 0;
    var end = samples[samples.length - 1];
    var target = end.t - ms;
    var start = samples[0];
    for (var i = samples.length - 1; i >= 0; i--) {
      if (samples[i].t <= target) { start = samples[i]; break; }
    }
    var dt = (end.t - start.t) / 1000;
    if (dt < 0.3) return 0;
    return rateOver(end.b - start.b, dt);
  }

  /** Объём данных для строки под плитками: «1.2 ГБ», «380 МБ». */
  function fmtBytes(bytes) {
    var mb = bytes / (1024 * 1024);
    if (mb >= 1024) return (mb / 1024).toFixed(mb >= 10240 ? 0 : 1) + ' ГБ';
    if (mb >= 10) return mb.toFixed(0) + ' МБ';
    if (mb >= 1) return (mb.toFixed(1)) + ' МБ';
    return Math.max(1, Math.round(bytes / 1024)) + ' КБ';
  }

  /* ----------------------------- DOM ----------------------------- */

  var el = {
    status: document.getElementById('statusText'),
    bigValue: document.getElementById('bigValue'),
    bigUnit: document.getElementById('bigUnit'),
    bigLabel: document.getElementById('bigLabel'),
    dial: document.getElementById('dial'),
    dialLabel: document.getElementById('dialLabel'),
    dialHint: document.getElementById('dialHint'),
    dialProgress: document.getElementById('dialProgress'),
    chart: document.getElementById('chart'),
    mPing: document.getElementById('mPing'),
    mJitter: document.getElementById('mJitter'),
    mDown: document.getElementById('mDown'),
    mUp: document.getElementById('mUp'),
    notice: document.getElementById('notice'),
    noticeText: document.getElementById('noticeText'),
    noticeBtn: document.getElementById('noticeBtn'),
    historyList: document.getElementById('historyList'),
    historyEmpty: document.getElementById('historyEmpty'),
    historyClear: document.getElementById('historyClear'),
    edge: document.getElementById('edge'),
    detail: document.getElementById('detail')
  };

  var ARC_LEN = 2 * Math.PI * 53; // r=53 в SVG

  var state = {
    running: false,
    stopped: false,
    result: null,
    controller: null,
    progress: 0,
    chart: { samples: [], peak: 1, startT: 0 },
    chartCtx: null,
    chartW: 0,
    chartH: 0
  };

  /* --------------------------- утилиты --------------------------- */

  function now() { return performance.now(); }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function median(values) {
    if (!values.length) return null;
    var s = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  /** Скорость как у speedtest: все байты за устойчивое окно, делить
      на его время. Без «пиков» и без «провалов» отдельно. */
  function rateOver(bytes, secs) {
    return (bytes * 8) / Math.max(secs, 0.05) / 1e6;
  }

  function fmtSpeed(v) {
    if (v == null || !isFinite(v)) return 'н/д';
    if (v >= 100) return v.toFixed(0);
    if (v >= 10) return v.toFixed(1);
    return v.toFixed(2);
  }

  function fmtMs(v) {
    if (v == null || !isFinite(v)) return 'н/д';
    return v >= 100 ? String(Math.round(v)) : (Math.round(v * 10) / 10).toFixed(v < 10 ? 1 : 0);
  }

  function cacheBust(url) {
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'r=' + Math.random().toString(36).slice(2, 9);
  }

  function describeError(err, url) {
    if (!err) return 'неизвестная ошибка';
    if (err.name === 'TimeoutError') return 'сервер не ответил вовремя';
    if (err.name === 'AbortError') return 'запрос прерван';
    if (err.name === 'TypeError' && typeof url === 'string') {
      return 'нет ответа или сервер не разрешает CORS';
    }
    if (err.message) return err.message;
    return String(err);
  }

  function aborted() {
    return new DOMException('aborted', 'AbortError');
  }

  /** Связывает внешний signal с таймаутом одного запроса. */
  function withTimeout(signal, ms) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort(new DOMException('timeout', 'TimeoutError'));
    }, ms);
    function onAbort() { ctrl.abort(signal && signal.reason); }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      signal: ctrl.signal,
      cleanup: function () {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    };
  }

  /* --------------------- замер: пинг/джиттер --------------------- */

  function measureLatency(signal) {
    var urls = CFG.latency.urls;
    var count = CFG.latency.sampleCount || 6;
    var samples = [];
    var started = now();

    function one(overrideUrl, record) {
      if (signal.aborted) return Promise.reject(aborted());
      var keep = record !== false;
      function add(dt) { if (keep) samples.push(dt); }
      if (now() - started > BUDGET.latency && samples.length) return Promise.resolve();
      var url = cacheBust(overrideUrl || urls[0]);
      var t0 = now();
      var guard = withTimeout(signal, REQ_TIMEOUT);
      return fetch(url, { cache: 'no-store', signal: guard.signal, mode: 'cors', credentials: 'omit' })
        .then(function (res) {
          // Время до первого байта + корректное закрытие соединения.
          if (res.body && res.body.getReader) {
            var reader = res.body.getReader();
            return reader.read().then(function (chunk) {
              if (!chunk.done) {
                add(now() - t0);
                reader.cancel().catch(function () {});
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return;
              }
              add(now() - t0);
              if (!res.ok) throw new Error('HTTP ' + res.status);
            });
          }
          return res.arrayBuffer().then(function () {
            add(now() - t0);
            if (!res.ok) throw new Error('HTTP ' + res.status);
          });
        })
        .finally(guard.cleanup);
    }

    // Прогрев: первый запрос поднимает DNS/TLS, его время в статистику не идёт.
    var chain = one(urls[0], false);
    for (var i = 0; i < count; i++) {
      chain = chain.then(function () {
        return one(urls[0]).then(function () { return sleep(25); });
      }).catch(function (err) {
        if (signal.aborted) throw err;
        // один неудачный пинг не валит весь замер — пробуем дальше
        return sleep(60);
      });
    }

    return chain.then(function () {
      if (signal.aborted) throw aborted();
      if (!samples.length) throw new Error('ни один запрос не прошёл');
      var diffs = [];
      for (var k = 1; k < samples.length; k++) diffs.push(Math.abs(samples[k] - samples[k - 1]));
      // джиттер — медианный разброс между соседними замерами:
      // один выброс не портит цифру
      return { ping: median(samples), jitter: diffs.length ? median(diffs) : 0 };
    });
  }

  /* ---------------------- замер: скачивание ---------------------- */

  function measureDownload(opts) {
    var signal = opts.signal;
    var duration = opts.durationMs || BUDGET.download;
    var budget = opts.budget || DOWN_BUDGET;
    var streamCount = streamsFor(CFG.download.streams || 8, opts.ping, 8);
    var started = now();
    var deadline = started + duration;
    var warmEnd = started + warmupMs(duration, opts.ping);
    var total = 0;        // принято всего
    var baseBytes = 0;    // принято к концу разгона
    var baseAt = 0;       // время конца разгона (0 — разгон ещё идёт)
    var errors = [];
    var limitHit = false; // сервер ответил 429 — больше не просим
    var samples = [];     // точки «время — байты» за устойчивое окно
    var extended = false; // окно уже продлевали (только один раз)

    function rate() {
      if (!baseAt) return 0;
      var secs = Math.max((now() - baseAt) / 1000, 0.001);
      return ((total - baseBytes) * 8) / secs / 1e6;
    }

    // Раз в четверть секунды пишем точку «время — сколько прошло».
    // По точкам видно, растёт ли скорость к концу окна.
    var ticker = setInterval(function () {
      if (signal.aborted || now() >= deadline) { clearInterval(ticker); return; }
      if (!baseAt && now() >= warmEnd) {
        baseAt = now();
        baseBytes = total;
        // Сколько байт хватит на окно: от скорости на разгоне.
        var warmSecs = Math.max((baseAt - started) / 1000, 0.3);
        budget = Math.min(budget, Math.max(DOWN_BUDGET_MIN, (total / warmSecs) * BUDGET_SECS));
      }
      if (baseAt) {
        samples.push({ t: now(), b: total });
        if (samples.length > 400) samples.shift();
        if (!extended && now() - baseAt >= (deadline - baseAt) * EXTEND_AT) {
          var recent = recentRate(samples, RISE_WINDOW_MS);
          if (recent > 0 && rate() > 0 && recent > rate() * RISE_LIMIT) {
            deadline += EXTEND_MS;
            budget += DOWN_BUDGET_MIN; // окно длиннее — и байт больше
            opts.onExtend && opts.onExtend();
          }
          extended = true; // продлеваем не больше одного раза
        }
      }
      opts.onProgress && opts.onProgress({
        mbit: rate(),
        streams: streamCount,
        fraction: Math.min(1, (now() - started) / Math.max(1, deadline - started))
      });
    }, 250);

    function stopTicker() { clearInterval(ticker); }

    // Каждый поток идёт на свой хост: у hosts разные соединения,
    // поэтому канал занят полнее и цифры ближе к speedtest.
    function worker(index) {
      var source = CFG.download.sources[index % CFG.download.sources.length];
      return (function loop() {
        if (signal.aborted || now() >= deadline || limitHit) return Promise.resolve();
        if (errors.length >= 6 && total === 0) return Promise.resolve();

        // Не просим больше, чем осталось до лимита трафика прогона.
        var left = budget - total;
        if (left < 256 * 1024) return Promise.resolve();
        var want = Math.min(DOWN_CHUNK, left);

        var url = cacheBust(source.url(want));
        var guard = withTimeout(signal, duration + 15000);

        return fetch(url, { cache: 'no-store', signal: guard.signal, mode: 'cors', credentials: 'omit' })
          .then(function (res) {
            if (res.status === 429) {
              throw Object.assign(new Error('сервер ограничил запросы (429)'), { name: 'RateLimit' });
            }
            if (!res.ok) throw new Error('HTTP ' + res.status);
            if (!res.body || !res.body.getReader) {
              return res.arrayBuffer().then(function (buf) {
                total += buf.byteLength;
              });
            }
            var reader = res.body.getReader();
            return (function pump() {
              return reader.read().then(function (chunk) {
                if (chunk.done) return;
                total += chunk.value ? chunk.value.byteLength : 0;
                if (now() >= deadline || total >= budget) {
                  return reader.cancel().catch(function () {});
                }
                return pump();
              });
            })();
          })
          .catch(function (err) {
            if (signal.aborted) throw aborted();
            if (err && err.name === 'RateLimit') limitHit = true;
            errors.push(describeError(err, url));
            return sleep(80);
          })
          .then(function () {
            // Файл отдан целиком раньше дедлайна — просим следующий.
            if (!limitHit && now() < deadline && total < budget && !signal.aborted && errors.length < 6) return loop();
            return undefined;
          })
          .finally(guard.cleanup);
      })();
    }

    var workers = [];
    for (var i = 0; i < streamCount; i++) workers.push(worker(i));

    return Promise.all(workers.map(function (p) {
      return p.catch(function (err) { if (signal.aborted) throw err; });
    })).then(function () {
      stopTicker();
      if (signal.aborted) throw aborted();
      if (!baseAt) { baseAt = warmEnd; baseBytes = 0; }
      // Если лимит кончился быстрее разгона, считаем весь прогон: на
      // быстром канале иначе окно пустое и цифра бессмысленна.
      var shortRun = (now() - baseAt) < 1000;
      var fromAt = shortRun ? started : baseAt;
      var fromBytes = shortRun ? 0 : baseBytes;
      // Окно могло кончиться раньше дедлайна — из-за лимита трафика.
      var endAt = Math.min(now(), deadline);
      var secs = (endAt - fromAt) / 1000;
      var counted = total - fromBytes;
      if (counted <= 0) {
        throw new Error(errors.length ? errors[0] : 'не удалось принять данные');
      }
      return {
        mbit: rateOver(counted, secs),
        bytes: counted,
        spent: total,
        secs: secs,
        streams: streamCount,
        extended: extended
      };
    }).catch(function (err) {
      stopTicker();
      throw err;
    });
  }

  /* ------------------------ замер: отдача ------------------------ */

  var payloadCache = null;
  function payloadBase() {
    if (!payloadCache) {
      var buf = new Uint8Array(256 * 1024);
      if (window.crypto && window.crypto.getRandomValues) {
        // блоками, чтобы не упереться в лимит getRandomValues
        for (var o = 0; o < buf.length; o += 65536) {
          window.crypto.getRandomValues(buf.subarray(o, Math.min(o + 65536, buf.length)));
        }
      } else {
        for (var i = 0; i < buf.length; i++) buf[i] = (Math.random() * 256) | 0;
      }
      payloadCache = buf;
    }
    return payloadCache;
  }

  function makeBlob(size) {
    var base = payloadBase();
    var parts = [];
    var left = size;
    while (left > 0) {
      var take = Math.min(left, base.byteLength);
      parts.push(take === base.byteLength ? base : base.subarray(0, take));
      left -= take;
    }
    return new Blob(parts, { type: 'text/plain' });
  }

  function uploadOnce(url, blob, signal, onBytes, deadlineTs, stopWhen) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var settled = false;
      var sent = 0;
      var hardTimer = null;

      function finish(err) {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err); else resolve(sent);
      }
      function onAbort() {
        try { xhr.abort(); } catch (e) { /* уже завершён */ }
        finish(null);
      }

      xhr.open('POST', url, true);
      // Дедлайн теста обрывает отправку сам, свой таймаут XHR — только страховка.
      xhr.timeout = 60000;
      // text/plain входит в safelisted-типы: без preflight-запроса.
      xhr.setRequestHeader('Content-Type', 'text/plain');

      xhr.upload.onprogress = function (e) {
        var delta = e.loaded - sent;
        if (delta > 0) { sent = e.loaded; onBytes(delta); }
        // Лимит трафика прогона: досылать нечего — обрываем отправку.
        if (stopWhen && stopWhen()) onAbort();
      };
      xhr.onload = function () {
        if (xhr.status === 429) {
          finish(Object.assign(new Error('сервер ограничил запросы (429)'), { name: 'RateLimit' }));
        } else if (xhr.status >= 200 && xhr.status < 400) {
          if (sent === 0) { sent = blob.size; onBytes(blob.size); }
          finish(null);
        } else {
          finish(new Error('HTTP ' + xhr.status));
        }
      };
      xhr.onerror = function () { finish(new Error('нет ответа или CORS')); };
      xhr.ontimeout = function () {
        finish(Object.assign(new Error('сервер не ответил вовремя'), { name: 'TimeoutError' }));
      };

      if (signal) {
        if (signal.aborted) { finish(null); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      // Жёсткий дедлайн: обрываем отправку, чтобы тест не тянулся
      // дольше отведённого времени. Уже отправленные байты учитываются.
      if (deadlineTs) {
        hardTimer = setTimeout(onAbort, Math.max(0, deadlineTs - now()));
      }
      try {
        xhr.send(blob);
      } catch (e) {
        finish(e);
      }
    });
  }

  function measureUpload(opts) {
    var signal = opts.signal;
    var duration = opts.durationMs || BUDGET.upload;
    var budget = opts.budget || UP_BUDGET;
    var streamCount = streamsFor(CFG.upload.streams || 6, opts.ping, 6);
    var started = now();
    var deadline = started + duration;
    var warmEnd = started + warmupMs(duration, opts.ping);
    var total = 0;
    var baseBytes = 0;
    var baseAt = 0;
    var errors = [];
    var limitHit = false;
    var samples = [];
    var extended = false;
    var blob = makeBlob(UPLOAD_CHUNK);

    function rate() {
      if (!baseAt) return 0;
      var secs = Math.max((now() - baseAt) / 1000, 0.001);
      return ((total - baseBytes) * 8) / secs / 1e6;
    }

    // Раз в четверть секунды пишем точку «время — сколько прошло».
    // По точкам видно, растёт ли скорость к концу окна.
    var ticker = setInterval(function () {
      if (signal.aborted || now() >= deadline) { clearInterval(ticker); return; }
      if (!baseAt && now() >= warmEnd) {
        baseAt = now();
        baseBytes = total;
        // Сколько байт хватит на окно: от скорости на разгоне.
        var warmSecs = Math.max((baseAt - started) / 1000, 0.3);
        budget = Math.min(budget, Math.max(UP_BUDGET_MIN, (total / warmSecs) * BUDGET_SECS));
      }
      if (baseAt) {
        samples.push({ t: now(), b: total });
        if (samples.length > 400) samples.shift();
        if (!extended && now() - baseAt >= (deadline - baseAt) * EXTEND_AT) {
          var recent = recentRate(samples, RISE_WINDOW_MS);
          if (recent > 0 && rate() > 0 && recent > rate() * RISE_LIMIT) {
            deadline += EXTEND_MS;
            budget += UP_BUDGET_MIN; // окно длиннее — и байт больше
            opts.onExtend && opts.onExtend();
          }
          extended = true; // продлеваем не больше одного раза
        }
      }
      opts.onProgress && opts.onProgress({
        mbit: rate(),
        streams: streamCount,
        fraction: Math.min(1, (now() - started) / Math.max(1, deadline - started))
      });
    }, 250);

    function stopTicker() { clearInterval(ticker); }

    // 6 потоков раскладываются по четырём хостам Cloudflare.
    function worker(index) {
      var source = CFG.upload.sources[index % CFG.upload.sources.length];
      var url = source.url();
      return (function loop() {
        if (signal.aborted || now() >= deadline || limitHit || total >= budget) return Promise.resolve();
        if (errors.length >= 3 && total === 0) return Promise.resolve();

        var overBudget = function () { return total >= budget || now() >= deadline; };
        return uploadOnce(url, blob, signal, function (delta) { total += delta; }, deadline, overBudget)
          .then(function () {
            if (!limitHit && now() < deadline && total < budget && !signal.aborted) return loop();
            return undefined;
          })
          .catch(function (err) {
            if (signal.aborted) throw aborted();
            if (err && err.name === 'RateLimit') limitHit = true;
            errors.push(describeError(err, url));
            if (!limitHit && now() < deadline && errors.length < 3) return sleep(100).then(loop);
            return undefined;
          });
      })();
    }

    var workers = [];
    for (var i = 0; i < streamCount; i++) workers.push(worker(i));

    return Promise.all(workers.map(function (p) {
      return p.catch(function (err) { if (signal.aborted) throw err; });
    })).then(function () {
      stopTicker();
      if (signal.aborted) throw aborted();
      if (!baseAt) { baseAt = warmEnd; baseBytes = 0; }
      // Если лимит кончился быстрее разгона, считаем весь прогон: на
      // быстром канале иначе окно пустое и цифра бессмысленна.
      var shortRun = (now() - baseAt) < 1000;
      var fromAt = shortRun ? started : baseAt;
      var fromBytes = shortRun ? 0 : baseBytes;
      // Окно могло кончиться раньше дедлайна — из-за лимита трафика.
      var endAt = Math.min(now(), deadline);
      var secs = (endAt - fromAt) / 1000;
      var counted = total - fromBytes;
      if (counted <= 0) {
        throw new Error(errors.length ? errors[0] : 'сервер не принял данные');
      }
      return {
        mbit: rateOver(counted, secs),
        bytes: counted,
        spent: total,
        secs: secs,
        streams: streamCount,
        extended: extended
      };
    }).catch(function (err) {
      stopTicker();
      throw err;
    });
  }

  /* --------------------------- графика --------------------------- */

  function setupCanvas() {
    if (!el.chart) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var rect = el.chart.getBoundingClientRect();
    state.chartW = Math.max(rect.width, 1);
    state.chartH = Math.max(rect.height, 1);
    el.chart.width = Math.round(state.chartW * dpr);
    el.chart.height = Math.round(state.chartH * dpr);
    state.chartCtx = el.chart.getContext('2d');
    state.chartCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawChart();
  }

  function pushChart(mbit) {
    if (!isFinite(mbit)) return;
    state.chart.samples.push({ t: now() / 1000, v: mbit });
    if (state.chart.samples.length > 240) state.chart.samples.shift();
    state.chart.peak = Math.max(state.chart.peak, mbit);
    drawChart();
  }

  function resetChart() {
    state.chart.samples = [];
    state.chart.peak = 1;
    state.chart.startT = now() / 1000;
    drawChart();
  }

  function drawChart() {
    var ctx = state.chartCtx;
    if (!ctx) return;
    var w = state.chartW, h = state.chartH;
    ctx.clearRect(0, 0, w, h);

    var samples = state.chart.samples;
    var padY = 6;
    var usable = h - padY * 2;

    // сетка
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (var g = 1; g <= 2; g++) {
      var y = padY + (usable / 3) * g;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    if (!samples.length) return;

    var peak = Math.max(state.chart.peak * 1.15, 0.5);
    var start = state.chart.startT || samples[0].t;
    var span = Math.max(samples[samples.length - 1].t - start, 0.6);

    ctx.beginPath();
    ctx.moveTo(0, h - padY);
    for (var i = 0; i < samples.length; i++) {
      var x = ((samples[i].t - start) / span) * w;
      var yy = h - padY - (samples[i].v / peak) * usable;
      if (i === 0) ctx.lineTo(Math.max(0, x), yy);
      else {
        var prevX = ((samples[i - 1].t - start) / span) * w;
        var prevY = h - padY - (samples[i - 1].v / peak) * usable;
        ctx.bezierCurveTo((prevX + x) / 2, prevY, (prevX + x) / 2, yy, Math.max(0, x), yy);
      }
    }
    ctx.lineTo(w, h - padY);
    ctx.closePath();

    var grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(58,212,255,0.30)');
    grad.addColorStop(1, 'rgba(58,212,255,0.00)');
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (var j = 0; j < samples.length; j++) {
      var xx = ((samples[j].t - start) / span) * w;
      var yyy = h - padY - (samples[j].v / peak) * usable;
      if (j === 0) ctx.moveTo(xx, yyy);
      else {
        var pX = ((samples[j - 1].t - start) / span) * w;
        var pY = h - padY - (samples[j - 1].v / peak) * usable;
        ctx.bezierCurveTo((pX + xx) / 2, pY, (pX + xx) / 2, yyy, xx, yyy);
      }
    }
    ctx.strokeStyle = '#3ad4ff';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // точка на конце
    if (samples.length > 1) {
      var lx = ((samples[samples.length - 1].t - start) / span) * w;
      var ly = h - padY - (samples[samples.length - 1].v / peak) * usable;
      ctx.beginPath();
      ctx.arc(Math.min(lx, w - 2), ly, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = '#3ad4ff';
      ctx.fill();
    }
  }

  /* ------------------------- интерфейс --------------------------- */

  function setStatus(text) { el.status.textContent = text; }

  function setProgress(p) {
    state.progress = Math.max(0, Math.min(1, p));
    if (el.dialProgress) {
      el.dialProgress.style.strokeDashoffset = String(ARC_LEN * (1 - state.progress));
    }
  }

  function setBig(value, unit, label) {
    el.bigValue.textContent = value;
    el.bigValue.classList.toggle('is-idle', value === '—');
    el.bigUnit.textContent = unit;
    el.bigLabel.textContent = label;
  }

  function updateMetrics() {
    var r = state.result;
    el.mPing.textContent = r && r.ping != null ? fmtMs(r.ping) : (r && r.pingError ? 'н/д' : '—');
    el.mJitter.textContent = r && r.jitter != null ? fmtMs(r.jitter) : (r && r.pingError ? 'н/д' : '—');
    el.mDown.textContent = r && r.down != null ? fmtSpeed(r.down) : (r && r.downError ? 'н/д' : '—');
    el.mUp.textContent = r && r.up != null ? fmtSpeed(r.up) : (r && r.upError ? 'н/д' : '—');
    el.mPing.title = (r && r.pingError) ? r.pingError : '';
    el.mJitter.title = (r && r.pingError) ? r.pingError : '';
    el.mDown.title = (r && r.downError) ? r.downError : '';
    el.mUp.title = (r && r.upError) ? r.upError : '';
  }

  function resetMetrics() {
    state.result = null;
    el.mPing.textContent = '—'; el.mJitter.textContent = '—';
    el.mDown.textContent = '—'; el.mUp.textContent = '—';
    ['mPing', 'mJitter', 'mDown', 'mUp'].forEach(function (k) { el[k].title = ''; });
  }

  /** Что видно под плитками: сколько данных прошло и за сколько секунд. */
  function setDetail(text) {
    if (el.detail) el.detail.textContent = text || '';
  }

  function showNotice(text) {
    el.noticeText.textContent = text;
    el.notice.hidden = false;
  }

  function hideNotice() { el.notice.hidden = true; }

  /* ------------------ узел, к которому идёт замер ------------------ */

  /** Cloudflare сам сообщает, какой узел принял запрос. Замер идёт
      к той же сети, поэтому это тот же узел. */
  function loadEdge() {
    if (!el.edge) return;
    fetch('https://speed.cloudflare.com/meta', { cache: 'no-store', credentials: 'omit' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (info) {
        if (!info) { el.edge.textContent = 'Узел: Cloudflare'; return; }
        // Поля могут прийти как строка, а могут и не прийти вовсе.
        var colo = typeof info.colo === 'string' ? info.colo : '';
        var city = typeof info.city === 'string' ? info.city : '';
        var country = typeof info.country === 'string' ? info.country : '';
        var place = [city, country].filter(Boolean).join(', ');
        el.edge.textContent = 'Узел: Cloudflare' + (colo ? ' ' + colo : '') + (place ? ' · ' + place : '');
      })
      .catch(function () {
        el.edge.textContent = 'Узел: Cloudflare';
      });
  }

  function setRunningUi(running) {
    el.dial.classList.toggle('is-running', running);
    el.dialLabel.textContent = running ? 'Стоп' : (state.result ? 'Ещё раз' : 'Старт');
    if (!running && state.progress > 0.999) setProgress(0);
  }

  /* ------------------------- прогон теста ------------------------ */

  function runTest() {
    if (state.running) { stopTest(); return; }

    state.running = true;
    state.stopped = false;
    state.result = null;
    state.controller = new AbortController();
    var signal = state.controller.signal;

    hideNotice();
    loadEdge();
    resetMetrics();
    resetChart();
    setProgress(0);
    setRunningUi(true);
    setStatus('Замер…');
    setBig('—', 'мс', 'Пинг');

    var result = { ping: null, jitter: null, down: null, up: null };
    var failures = [];
    var detailDown = '';
    setDetail('');

    function phase(frac, name) {
      setProgress(frac);
      setStatus(name);
    }

    measureLatency(signal).catch(function (err) {
      if (signal.aborted) throw err;
      // пинг не получился — не повод отменять скачивание и отдачу
      result.pingError = describeError(err);
      return null;
    }).then(function (lat) {
      if (signal.aborted) throw aborted();
      if (lat) {
        result.ping = lat.ping;
        result.jitter = lat.jitter;
        state.result = result;
        updateMetrics();
        setBig(fmtMs(lat.ping), 'мс', 'Пинг');
      } else {
        state.result = result;
        updateMetrics();
      }

      phase(0.14, 'Скачивание');
      setBig('0.0', 'Мбит/с', 'Скачивание');

      return measureDownload({
        signal: signal,
        ping: result.ping,
        durationMs: BUDGET.download,
        onExtend: function () { setStatus('Скачивание · окно больше'); },
        onProgress: function (p) {
          phase(0.14 + p.fraction * 0.48, 'Скачивание');
          setBig(fmtSpeed(p.mbit), 'Мбит/с', 'Скачивание');
          setDetail(p.streams + ' потоков · ' + Math.round(p.fraction * 10) / 10);
          pushChart(p.mbit);
        }
      }).then(function (dl) {
        result.down = dl.mbit;
        pushChart(dl.mbit);
        detailDown = '↓ ' + fmtBytes(dl.bytes) + ' за ' + dl.secs.toFixed(1) + ' с';
        setDetail(detailDown + ' · ' + dl.streams + ' потоков');
      }).catch(function (err) {
        if (signal.aborted) throw err;
        result.downError = describeError(err);
      });
    }).then(function () {
      state.result = result;
      updateMetrics();
      if (signal.aborted) throw aborted();

      phase(0.62, 'Отдача');
      setBig('0.0', 'Мбит/с', 'Отдача');
      resetChart();

      return measureUpload({
        signal: signal,
        ping: result.ping,
        durationMs: BUDGET.upload,
        onExtend: function () { setStatus('Отдача · окно больше'); },
        onProgress: function (p) {
          phase(0.62 + p.fraction * 0.38, 'Отдача');
          setBig(fmtSpeed(p.mbit), 'Мбит/с', 'Отдача');
          setDetail(detailDown + ' · ' + p.streams + ' потоков');
          pushChart(p.mbit);
        }
      }).then(function (ul) {
        result.up = ul.mbit;
        pushChart(ul.mbit);
        setDetail(detailDown + ' · ↑ ' + fmtBytes(ul.bytes) + ' за ' + ul.secs.toFixed(1) + ' с');
      }).catch(function (err) {
        if (signal.aborted) throw err;
        result.upError = describeError(err);
      });
    }).then(function () {
      if (signal.aborted) throw aborted();

      state.result = result;
      updateMetrics();
      setProgress(1);
      state.running = false;
      setRunningUi(false);

      if (result.pingError) failures.push('Пинг: ' + result.pingError);
      if (result.downError) failures.push('Скачивание: ' + result.downError);
      if (result.upError) failures.push('Отдача: ' + result.upError);

      // Записываем в историю, если есть хотя бы одно измерение.
      if (result.ping != null || result.down != null || result.up != null) {
        saveHistory(result);
        renderHistory();
      }

      if (failures.length) {
        setStatus('Частично');
        showNotice(failures.join(' · ') + '. Нажмите «Повторить».');
      } else {
        setStatus('Готово');
      }

      if (result.down != null) setBig(fmtSpeed(result.down), 'Мбит/с', 'Скачивание');
      else if (result.ping != null) setBig(fmtMs(result.ping), 'мс', 'Пинг');
      else setBig('н/д', '', 'Нет данных');

      el.dialLabel.textContent = 'Ещё раз';
      window.setTimeout(function () { if (!state.running) setProgress(0); }, 900);
    }).catch(function (err) {
      state.running = false;
      setRunningUi(false);
      setProgress(0);
      state.result = result;
      updateMetrics();
      el.dialLabel.textContent = 'Ещё раз';
      if ((signal && signal.aborted) || state.stopped) {
        setStatus('Остановлено');
        setBig('—', '', 'Остановлено');
        return;
      }
      setStatus('Ошибка');
      setBig('—', '', 'Не удалось измерить');
      showNotice(describeError(err) + '. Проверьте подключение и нажмите «Повторить».');
    });
  }

  function stopTest() {
    if (!state.running || !state.controller) return;
    state.stopped = true;
    state.controller.abort();
    setStatus('Останавливаю…');
  }

  /* --------------------------- история --------------------------- */

  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      if (!raw) return [];
      var data = JSON.parse(raw);
      if (!Array.isArray(data)) return [];
      return data.slice(0, HISTORY_MAX);
    } catch (e) {
      return [];
    }
  }

  function saveHistory(r) {
    try {
      var entry = {
        t: Date.now(),
        ping: r.ping != null ? Math.round(r.ping * 10) / 10 : null,
        jitter: r.jitter != null ? Math.round(r.jitter * 10) / 10 : null,
        down: r.down != null ? Math.round(r.down * 100) / 100 : null,
        up: r.up != null ? Math.round(r.up * 100) / 100 : null
      };
      if (entry.ping == null && entry.down == null && entry.up == null) return;
      var list = loadHistory();
      list.unshift(entry);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)));
    } catch (e) {
      // localStorage может быть недоступен (приватный режим) — не критично
    }
  }

  function renderHistory() {
    var list = loadHistory();
    el.historyList.textContent = '';
    el.historyEmpty.hidden = list.length > 0;
    el.historyClear.hidden = list.length === 0;

    list.forEach(function (entry) {
      var d = new Date(entry.t);
      var li = document.createElement('li');
      li.className = 'history__item';

      var time = document.createElement('span');
      time.className = 'history__time';
      time.innerHTML =
        String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') +
        '<br>' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');

      var vals = document.createElement('span');
      vals.className = 'history__vals';
      vals.innerHTML =
        '↓ <b>' + (entry.down != null ? fmtSpeed(entry.down) : 'н/д') + '</b>' +
        ' ↑ <b>' + (entry.up != null ? fmtSpeed(entry.up) : 'н/д') + '</b>' +
        (entry.ping != null ? ' · пинг <b>' + fmtMs(entry.ping) + '</b> мс' : '') +
        (entry.jitter != null ? ' · джиттер <b>' + fmtMs(entry.jitter) + '</b> мс' : '');

      li.appendChild(time);
      li.appendChild(vals);
      el.historyList.appendChild(li);
    });
  }

  /* ---------------------------- события -------------------------- */

  el.dial.addEventListener('click', function () {
    if (state.running) stopTest();
    else runTest();
  });

  el.noticeBtn.addEventListener('click', function () {
    if (!state.running) runTest();
  });

  el.historyClear.addEventListener('click', function () {
    try { localStorage.removeItem(HISTORY_KEY); } catch (e) { /* ignore */ }
    renderHistory();
  });

  window.addEventListener('resize', function () {
    setupCanvas();
  });

  /* ------------------------- service worker ---------------------- */

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function (err) {
        console.warn('Service worker не зарегистрирован:', err);
      });
    });
  }

  /* ---------------------------- старт ---------------------------- */

  setupCanvas();
  loadEdge();
  renderHistory();
  resetMetrics();
  setBig('—', 'Мбит/с', 'Нажмите «Старт»');
  setProgress(0);
})();

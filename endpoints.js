/* ============================================================
   endpoints.js — настройки двух направлений замера.
   Здесь только данные, весь алгоритм — в app.js.

   «Россия» — сеть Яндекс CDN:
     • скачивание: пробы /probes/100kb, /probes/1mb, /probes/10mb
       на служебном хосте, который по DNS отдаёт ближайший узел
       (из России — российский);
     • отдача: POST /upload?size=… на тот же хост;
     • пинг: https://yastatic.net/favicon.ico (42 байта).
   Все ответы приходят с Access-Control-Allow-Origin: *.

   «Заграница» — сеть Cloudflare (speed.cloudflare.com, t0…t3):
     • скачивание: /__down?bytes=…
     • отдача: POST /__up
     • пинг: /__down?bytes=1
   ============================================================ */

(function () {
  'use strict';

  /* ---------------------- Россия: Яндекс CDN --------------------- */

  // Служебный хост: DNS отдаёт ближайший узел сети.
  var YA = 'https://cdnrrtcrwqtgkafu6ulm.svc.cdn.yandex.net';

  var YA_SIZES = [10 * 1024 * 1024, 1024 * 1024, 100 * 1024];

  function yaDown(size) {
    return YA + '/probes/' + (size >= 10 * 1024 * 1024 ? '10mb'
      : size >= 1024 * 1024 ? '1mb' : '100kb');
  }

  var ru = {
    id: 'ru',
    title: 'Россия',
    edge: 'Яндекс CDN',

    latency: {
      sampleCount: 7,
      urls: ['https://yastatic.net/favicon.ico']
    },

    download: {
      streams: 6,
      sizes: YA_SIZES,           // что можно попросить за один запрос
      chunk: YA_SIZES[0],
      sources: [{ name: 'yandex', url: yaDown }]
    },

    upload: {
      streams: 4,
      chunk: 100 * 1024,         // больше CDN не принимает стабильно
      sources: [{
        name: 'yandex',
        url: function () { return YA + '/upload?size=' + (100 * 1024); }
      }]
    }
  };

  /* --------------------- Заграница: Cloudflare -------------------- */

  // Четыре хоста — четыре отдельных соединения.
  var HOSTS = [
    'https://t0.speed.cloudflare.com',
    'https://t1.speed.cloudflare.com',
    'https://t2.speed.cloudflare.com',
    'https://t3.speed.cloudflare.com'
  ];

  function downSources() {
    return HOSTS.map(function (host) {
      return {
        name: host,
        // bytes — сколько запросить; считаем фактически принятые байты.
        url: function (bytes) {
          return host + '/__down?bytes=' + bytes;
        }
      };
    });
  }

  function upSources() {
    return HOSTS.map(function (host) {
      return {
        name: host,
        url: function () { return host + '/__up'; }
      };
    });
  }

  var ab = {
    id: 'ab',
    title: 'Заграница',
    edge: 'Cloudflare',

    latency: {
      sampleCount: 7,
      // 1 байт с no-store: чистый RTT до ближайшего узла Cloudflare.
      urls: ['https://speed.cloudflare.com/__down?bytes=1']
    },

    download: {
      // 8 потоков на 4 хоста: по 2 потока на соединение.
      streams: 8,
      sizes: [8 * 1024 * 1024],
      chunk: 8 * 1024 * 1024,
      sources: downSources()
    },

    upload: {
      // 6 потоков на 4 хоста.
      streams: 6,
      chunk: 2 * 1024 * 1024,
      sources: upSources()
    }
  };

  window.SPEED_ENDPOINTS = { ru: ru, ab: ab };
})();

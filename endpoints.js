/* ============================================================
   endpoints.js — конфигурация сервера замера.
   Здесь только данные, весь алгоритм — в app.js.

   Замер идёт через сеть Cloudflare (speed.cloudflare.com).
   Cloudflare советует разносить параллельные потоки по хостам
   t0…t3.speed.cloudflare.com: у каждого хоста своё соединение.
   В браузере все потоки к одному хосту делят одно HTTP/2- или
   HTTP/3-соединение, и цифры выходят ниже реальных. Поэтому
   8 потоков скачивания и 6 потоков отдачи раскладываются
   по четырём хостам.

   Хосты t0…t3 отдают только /__down и /__up и разрешают CORS.
   Пинг меряется на основном хосте.
   ============================================================ */

(function () {
  'use strict';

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

  window.SPEED_ENDPOINTS = {
    cloudflare: {
      id: 'cloudflare',
      title: 'Cloudflare',

      latency: {
        sampleCount: 7,
        // 1 байт с no-store: чистый RTT до ближайшего узла Cloudflare.
        urls: ['https://speed.cloudflare.com/__down?bytes=1']
      },

      download: {
        // 8 потоков на 4 хоста: по 2 потока на соединение.
        streams: 8,
        sources: downSources()
      },

      upload: {
        // 6 потоков на 4 хоста.
        streams: 6,
        sources: upSources()
      },
    }
  };
})();

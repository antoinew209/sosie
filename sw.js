// La page : le reseau d'abord (version a jour des l'ouverture), la copie gardee si pas de reseau
// sous 4 s. Icones et manifeste : la copie d'abord. L'API (script.google.com, POST) ne passe jamais ici.
var CACHE = 'so-shell-v1';
var SHELL = ['./', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }));
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

// iPhone refuse d'afficher hors ligne une reponse gardee apres une redirection : copie propre.
function propre(res) {
  return res.redirected
    ? res.clone().blob().then(function (b) { return new Response(b, {status: res.status, statusText: res.statusText, headers: res.headers}); })
    : Promise.resolve(res.clone());
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var page = req.mode === 'navigate' || /\/$|\.html$/.test(url.pathname);
  if (page) {
    var reseau = fetch(url.origin + url.pathname, {cache: 'no-store'}).then(function (res) {
      if (res && res.ok) propre(res).then(function (copie) { caches.open(CACHE).then(function (c) { c.put('./', copie); }); });
      return res;
    });
    e.waitUntil(reseau.catch(function () {}));
    e.respondWith(
      Promise.race([reseau, new Promise(function (_, non) { setTimeout(non, 4000); })])
        .catch(function () { return caches.match('./').then(function (r) { return r || reseau; }); })
    );
    return;
  }
  e.respondWith(
    caches.match(req).then(function (cached) {
      return cached || fetch(req).then(function (res) {
        if (res && res.ok) { var copie = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copie); }); }
        return res;
      });
    })
  );
});

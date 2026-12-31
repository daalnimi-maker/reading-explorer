/*
 * 독서 탐험대 · AI 독후활동 — Service Worker (offline-first)
 *
 *  · 앱 셸(HTML · 매니페스트 · 아이콘): 설치할 때 미리 캐시 → 첫 실행부터 오프라인 동작
 *  · index.html · 페이지 이동: 네트워크 우선 → 오프라인이면 캐시로 폴백
 *  · 아이콘 · 기타 정적 파일: 캐시 우선
 *  · 음악(mp3): 설치 때는 건너뛰고, 처음 재생할 때 한 번만 지연 캐싱 (다음부터 오프라인 재생)
 *  · 웹폰트(외부 CDN): 한 번 받아 두고 캐시 우선
 */

const CACHE_PREFIX = "reading-explorer-";
const CACHE_NAME = CACHE_PREFIX + "v10";

// 설치 시 미리 캐시할 앱 셸 (음악 3곡은 용량이 커서 일부러 빼 둔다 → 지연 캐싱)
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
  "./privacy.html"
];

const AUDIO_PATTERN = /\.(mp3|m4a|ogg|wav)$/i;
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net"];

// 상대 경로 → sw.js 위치 기준 절대 URL (GitHub Pages 하위 경로 배포에서도 안전)
function absolute(path) {
  return new URL(path, self.location.href).href;
}

/* ------------------------------------------------------------------ *
 * install: 앱 셸 미리 캐시 + 새 버전 즉시 대기 해제
 * ------------------------------------------------------------------ */
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          APP_SHELL.map((path) =>
            // 파일 하나가 실패해도 나머지 캐시는 계속 진행
            cache.add(new Request(absolute(path), { cache: "reload" })).catch(() => null)
          )
        )
      )
      .catch(() => null)
      .then(() => self.skipWaiting())
  );
});

/* ------------------------------------------------------------------ *
 * activate: 예전 버전 캐시 정리 + 페이지 제어권 획득
 * ------------------------------------------------------------------ */
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .catch(() => null)
      .then(() => self.clients.claim())
  );
});

/* ------------------------------------------------------------------ *
 * fetch: 요청 종류별 전략
 * ------------------------------------------------------------------ */
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }

  // 외부 출처: 웹폰트 CDN만 캐시, 그 외(분석 도구 등)는 브라우저 기본 처리
  if (url.origin !== self.location.origin) {
    if (FONT_HOSTS.indexOf(url.hostname) !== -1) {
      event.respondWith(fontCacheFirst(request));
    }
    return;
  }

  // 음악 파일: 지연 캐싱 + 오프라인 재생 (Range 요청 지원)
  if (request.destination === "audio" || AUDIO_PATTERN.test(url.pathname)) {
    event.respondWith(handleAudio(request, url));
    return;
  }

  // 페이지 이동 · HTML: 네트워크 우선 → 오프라인 캐시 폴백
  if (request.mode === "navigate" || url.pathname.endsWith("/") || /\.html?$/i.test(url.pathname)) {
    event.respondWith(networkFirstPage(request));
    return;
  }

  // 아이콘 · 매니페스트 등 나머지 정적 파일: 캐시 우선
  event.respondWith(cacheFirst(request));
});

/* ------------------------------------------------------------------ *
 * 페이지(HTML): 네트워크 우선 → 실패/오프라인이면 캐시
 * ------------------------------------------------------------------ */
async function networkFirstPage(request) {
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok && fresh.status === 200 && fresh.type === "basic") {
      const copy = fresh.clone();
      caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(request.url, copy))
        .catch(() => {});
    }
    return fresh;
  } catch (err) {
    try {
      const cache = await caches.open(CACHE_NAME);
      const cached =
        (await cache.match(request, { ignoreSearch: true })) ||
        (await cache.match(absolute("./index.html"))) ||
        (await cache.match(absolute("./")));
      if (cached) return cached;
    } catch (cacheErr) {
      // 아래 오프라인 안내 페이지로
    }
    return offlinePage();
  }
}

/* ------------------------------------------------------------------ *
 * 정적 파일(아이콘 · 매니페스트 등): 캐시 우선 → 없으면 네트워크
 * ------------------------------------------------------------------ */
async function cacheFirst(request) {
  try {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
  } catch (err) {
    // 캐시를 못 열어도 네트워크로 계속
  }

  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === "basic") {
      const copy = response.clone();
      caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(request.url, copy))
        .catch(() => {});
    }
    return response;
  } catch (err) {
    return new Response("", { status: 504, statusText: "Offline" });
  }
}

/* ------------------------------------------------------------------ *
 * 음악: 처음 재생할 때 전체를 한 번 받아 캐시 → 이후 오프라인 재생
 * ------------------------------------------------------------------ */
async function handleAudio(request, url) {
  const cacheKey = url.origin + url.pathname;
  const rangeHeader = request.headers.get("range");
  let cached = null;
  let cache = null;

  try {
    cache = await caches.open(CACHE_NAME);
    cached = await cache.match(cacheKey);
  } catch (err) {
    cached = null;
  }

  // 아직 캐시에 없으면 이번에 전체 파일을 받아서 캐시에 넣고 그걸로 재생
  if (!cached && cache) {
    cached = await downloadAndCacheAudio(cache, cacheKey);
  }

  if (cached) {
    try {
      return await sliceAudio(cached, rangeHeader);
    } catch (err) {
      // 캐시가 깨져 있으면 지우고 네트워크 경로로 폴백
      if (cache) cache.delete(cacheKey).catch(() => {});
    }
  }

  try {
    return await fetch(request);
  } catch (err) {
    return new Response("", { status: 504, statusText: "Offline audio" });
  }
}

async function downloadAndCacheAudio(cache, cacheKey) {
  try {
    // Range 없는 일반 GET → 200 전체 응답을 받아 저장
    const response = await fetch(cacheKey, { cache: "no-store" });
    if (response && response.status === 200 && response.type === "basic") {
      await cache.put(cacheKey, response.clone());
      return response;
    }
    return null;
  } catch (err) {
    // 오프라인 · 용량 부족 등 → 캐시 없이 계속
    return null;
  }
}

// 캐시에 저장된 전체 음원에서 요청한 Range 구간만 잘라 206으로 응답
// (iOS Safari 등 Range 요청을 까다롭게 다루는 브라우저까지 안전하게 재생)
async function sliceAudio(cachedResponse, rangeHeader) {
  if (!rangeHeader) return cachedResponse;

  const buffer = await cachedResponse.arrayBuffer();
  const size = buffer.byteLength;
  const type = cachedResponse.headers.get("Content-Type") || "audio/mpeg";
  const fullHeaders = {
    "Content-Type": type,
    "Content-Length": String(size),
    "Accept-Ranges": "bytes"
  };

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || size === 0 || (match[1] === "" && match[2] === "")) {
    return new Response(buffer, { status: 200, headers: fullHeaders });
  }

  let start;
  let end;
  if (match[1] === "") {
    // bytes=-500 : 끝에서부터 500바이트
    const suffix = parseInt(match[2], 10);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(match[1], 10);
    end = match[2] === "" ? size - 1 : Math.min(parseInt(match[2], 10), size - 1);
  }

  if (isNaN(start) || isNaN(end) || start < 0 || start > end || start >= size) {
    return new Response("", {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers: { "Content-Range": "bytes */" + size }
    });
  }

  const chunk = buffer.slice(start, end + 1);
  return new Response(chunk, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": type,
      "Content-Length": String(chunk.byteLength),
      "Content-Range": "bytes " + start + "-" + end + "/" + size,
      "Accept-Ranges": "bytes"
    }
  });
}

/* ------------------------------------------------------------------ *
 * 외부 웹폰트: 캐시 우선 (오프라인에서도 글꼴 유지, 실패 시 시스템 글꼴)
 * ------------------------------------------------------------------ */
async function fontCacheFirst(request) {
  try {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
  } catch (err) {
    // 무시하고 네트워크 시도
  }

  try {
    const response = await fetch(request);
    if (response && (response.ok || response.type === "opaque")) {
      const copy = response.clone();
      caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(request, copy))
        .catch(() => {});
    }
    return response;
  } catch (err) {
    return new Response("", { status: 504, statusText: "Offline" });
  }
}

/* ------------------------------------------------------------------ *
 * 캐시에도 없고 오프라인일 때 보여 줄 안내 페이지
 * ------------------------------------------------------------------ */
function offlinePage() {
  const html =
    '<!doctype html><html lang="ko"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    "<title>독서 탐험대 · 오프라인</title>" +
    "<style>" +
    "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F7F1E5;color:#2B2118;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;text-align:center;padding:24px}" +
    "div{max-width:420px}h1{font-size:22px;margin:0 0 12px}" +
    "p{font-size:16px;line-height:1.65;color:#6E5D4F;margin:0}" +
    "button{margin-top:20px;padding:12px 24px;font-size:16px;font-weight:700;border:0;border-radius:12px;background:#D96B27;color:#fff;cursor:pointer}" +
    "</style></head><body><div>" +
    "<h1>지금은 인터넷에 연결되어 있지 않아요</h1>" +
    "<p>아직 이 화면이 기기에 저장되지 않았어요.<br>인터넷이 연결된 상태에서 한 번 열어 두면 다음부터는 오프라인에서도 열립니다.</p>" +
    '<button type="button" onclick="location.reload()">다시 시도</button>' +
    "</div></body></html>";
  return new Response(html, {
    status: 503,
    statusText: "Offline",
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
  });
}

// 阿里云社区 CK 自动续期 (Loon)
// aliyunWeb_data 是 JSON 数组 [{userId, avatar, token, userName}]，token 才是 Cookie 串。
// cron/手动: 每 2 小时带 token 依次请求首页、任务中心、getUser 触发会话活动，
//   合并每一步 Set-Cookie 写回 token；无新 Cookie 时只写日志、不发监控式通知。
// http-response: 用户打开阿里云 APP 积分商城触发 getUser 且登录有效时，
//   自动把请求 Cookie + 响应 Set-Cookie 合并存回（免手动重抓）。
// 通知只报真结果: 已续期(哪些 cookie 名变了) / 已自动抓到新CK / CK已失效需重抓(12h 节流)。

const KEY = "aliyunWeb_data";
const STATE_KEY = "aliyunWeb_renew_state";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const URLS = [
  "https://developer.aliyun.com/",
  "https://developer.aliyun.com/mission",
  "https://developer.aliyun.com/developer/api/my/user/getUser",
];

function parseCookie(str) {
  const map = {};
  (str || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) map[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return map;
}
function stringifyCookie(map) {
  return Object.keys(map).map((k) => k + "=" + map[k]).join("; ");
}
// 把 Set-Cookie 头合并进 map，返回变化的 cookie 名（忽略空值，不删登录票据）
function mergeSetCookie(map, header) {
  const changed = [];
  if (!header) return changed;
  String(header).split(/,(?=\s*[A-Za-z0-9_\-.]+\s*=)/).forEach((c) => {
    const first = c.split(";")[0];
    const i = first.indexOf("=");
    if (i <= 0) return;
    const name = first.slice(0, i).trim();
    const val = first.slice(i + 1).trim();
    if (!val) return;
    if (map[name] !== val) { map[name] = val; changed.push(name); }
  });
  return changed;
}
function loadStore() {
  const raw = $persistentStore.read(KEY) || "";
  try {
    const j = JSON.parse(raw);
    if (Array.isArray(j) && j.length && j[0] && typeof j[0] === "object") {
      return { list: j, isJson: true };
    }
  } catch (e) {}
  if (raw) return { list: [{ token: raw }], isJson: false };
  return { list: [], isJson: false };
}
function saveStore(store) {
  const val = store.isJson ? JSON.stringify(store.list) : (store.list[0] ? store.list[0].token : "");
  return $persistentStore.write(val, KEY);
}
function loadState() {
  try { return JSON.parse($persistentStore.read(STATE_KEY) || "{}"); } catch (e) { return {}; }
}
function saveState(s) { $persistentStore.write(JSON.stringify(s), STATE_KEY); }
function headerGet(headers, name) {
  if (!headers) return "";
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return headers[k];
  }
  return "";
}
function log(msg) { console.log("[阿里云CK续期] " + msg); }

// ---------- http-response 模式：打开 APP 时自动抓新 CK ----------
if (typeof $response !== "undefined" && $response) {
  try {
    let body = null;
    try { body = JSON.parse($response.body || ""); } catch (e) {}
    const ok = body && (String(body.code) === "200" || body.success === true) && body.data;
    if (!ok) { log("getUser 未登录/失效，不覆盖已存 CK"); $done({}); }
    else {
      const reqCookie = headerGet($request.headers, "Cookie");
      const map = parseCookie(reqCookie);
      const changed = mergeSetCookie(map, headerGet($response.headers, "Set-Cookie"));
      const store = loadStore();
      const d = body.data || {};
      const uid = d.userId || d.id || "";
      let item = null;
      for (const it of store.list) { if (uid && String(it.userId) === String(uid)) item = it; }
      if (!item) item = store.list[0] || null;
      const oldTicket = item ? parseCookie(item.token || "").login_aliyunid_ticket : "";
      if (!item) { item = {}; store.list.push(item); store.isJson = true; }
      if (uid) item.userId = uid;
      if (d.avatar || d.avatarUrl) item.avatar = d.avatar || d.avatarUrl;
      if (d.userName || d.nickName || d.name) item.userName = d.userName || d.nickName || d.name;
      // 已存 token 里有、本次请求没有的 cookie 保留
      const merged = parseCookie(item.token || "");
      Object.keys(map).forEach((k) => { merged[k] = map[k]; });
      item.token = stringifyCookie(merged);
      saveStore(store);
      const newTicket = merged.login_aliyunid_ticket || "";
      const state = loadState();
      log("已自动保存 CK，Set-Cookie 变化: " + (changed.join(",") || "无") +
          "，ticket " + (oldTicket === newTicket ? "未变" : "已更新"));
      if (state.expired && newTicket && oldTicket !== newTicket) {
        state.expired = false; saveState(state);
        $notification.post("阿里云CK续期", "已自动抓到新 CK", "后续每 2 小时自动保活续期");
      }
      $done({});
    }
  } catch (e) {
    log("抓取模式异常: " + e);
    $done({});
  }
} else {
// ---------- cron / 手动模式：保活续期 ----------
  const store = loadStore();
  if (!store.list.length || !store.list[0].token) {
    $notification.post("阿里云CK续期", "没有 CK", "打开阿里云 APP-首页-积分商城即可自动抓取");
    $done();
  } else {
    let accountIdx = 0;
    const allChanged = [];
    let anyOk = false;
    let anyExpired = false;

    function finish() {
      if (allChanged.length) saveStore(store);
      const state = loadState();
      const now = Date.now();
      if (anyExpired && !anyOk) {
        state.expired = true;
        if (!state.lastExpiredNotify || now - state.lastExpiredNotify > 12 * 3600 * 1000) {
          state.lastExpiredNotify = now;
          $notification.post("阿里云CK续期", "CK 已失效，需重抓",
            "打开阿里云 APP-首页-积分商城会自动抓到新 CK");
        } else {
          log("CK 已失效，通知已节流（12h 内只提醒一次）");
        }
      } else if (anyOk) {
        state.expired = false;
        state.lastOk = now;
        if (allChanged.length) {
          $notification.post("阿里云CK续期", "已续期",
            "更新了 " + [...new Set(allChanged)].join(", "));
        } else {
          log("会话活动请求成功，服务器未下发新 Cookie（服务端滑动续期无法从客户端确认），不发通知");
        }
      }
      saveState(state);
      log("完成 ok=" + anyOk + " expired=" + anyExpired +
          " changed=" + ([...new Set(allChanged)].join(",") || "无"));
      $done({ result: { ok: anyOk, expired: anyExpired, changed: [...new Set(allChanged)] } });
    }

    function runAccount() {
      if (accountIdx >= store.list.length) { finish(); return; }
      const item = store.list[accountIdx++];
      const map = parseCookie(item.token || "");
      let urlIdx = 0;
      function nextUrl() {
        if (urlIdx >= URLS.length) {
          item.token = stringifyCookie(map);
          runAccount();
          return;
        }
        const url = URLS[urlIdx++];
        $httpClient.get({
          url: url,
          timeout: 15000,
          "auto-cookie": false,
          "auto-redirect": false,
          insecure: false,
          headers: {
            Cookie: stringifyCookie(map),
            "User-Agent": UA,
            Referer: "https://developer.aliyun.com/",
            Accept: "application/json, text/html;q=0.9, */*;q=0.8",
          },
        }, (err, resp, data) => {
          if (err) { log(url + " 请求失败: " + err); nextUrl(); return; }
          const changed = mergeSetCookie(map, headerGet(resp.headers, "Set-Cookie"));
          changed.forEach((n) => allChanged.push(n));
          let note = "";
          if (url.indexOf("getUser") >= 0) {
            try {
              const j = JSON.parse(data);
              if (String(j.code) === "200" || j.success === true) { anyOk = true; note = "登录有效"; }
              else if (String(j.code) === "40001") { anyExpired = true; note = "登录已失效(40001)"; }
              else note = "code=" + j.code;
            } catch (e) { note = "响应非 JSON"; }
          }
          log(url + " status=" + resp.status +
              " set-cookie=" + (changed.join(",") || "无") + (note ? " " + note : ""));
          nextUrl();
        });
      }
      nextUrl();
    }
    runAccount();
  }
}

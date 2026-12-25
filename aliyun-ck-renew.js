// 阿里云社区 CK 自动续期 (Loon)
// 原理: 定时带旧 Cookie 请求 getUser, 服务器返回 Set-Cookie 时合并更新 aliyunWeb_data
// 用法: Loon 脚本 cron 每 6 小时跑一次; 首次仍需按原脚本抓一次 CK

const KEY = "aliyunWeb_data";
const URL = "https://developer.aliyun.com/developer/api/my/user/getUser";

function parseCookie(str) {
  const map = {};
  (str || "").split(";").forEach(p => {
    const i = p.indexOf("=");
    if (i > 0) map[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return map;
}
function stringify(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("; ");
}

const old = $persistentStore.read(KEY);
if (!old) {
  $notification.post("阿里云CK续期", "没有 CK", "先按原脚本抓一次");
  $done();
} else {
  $httpClient.get({
    url: URL,
    headers: {
      "Cookie": old,
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
      "Referer": "https://developer.aliyun.com/",
    },
  }, (err, resp, data) => {
    if (err) { $notification.post("阿里云CK续期", "请求失败", String(err)); $done(); return; }
    const setCookie = (resp.headers && (resp.headers["Set-Cookie"] || resp.headers["set-cookie"])) || "";
    let ok = false;
    try { ok = JSON.parse(data).code === 200 || !!JSON.parse(data).data; } catch (e) {}
    if (setCookie) {
      const merged = parseCookie(old);
      // Set-Cookie 可能多条逗号拼接, 只取每条第一个 name=value
      setCookie.split(/,(?=[^;]+?=)/).forEach(c => {
        const first = c.split(";")[0];
        const i = first.indexOf("=");
        if (i > 0) merged[first.slice(0, i).trim()] = first.slice(i + 1).trim();
      });
      $persistentStore.write(stringify(merged), KEY);
      $notification.post("阿里云CK续期", ok ? "已续期" : "已更新Cookie但状态异常", new Date().toLocaleString());
    } else {
      $notification.post("阿里云CK续期", ok ? "CK仍有效, 无新Cookie" : "CK可能已失效", "失效请重新抓一次");
    }
    $done();
  });
}

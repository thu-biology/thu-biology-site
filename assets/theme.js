/* 依台灣日期套用四季／節慶配色；設定在 data/site.json 的 themes。網址加 ?theme=<id> 可預覽。 */
(function () {
  var T = window.SITE_THEMES; if (!T) return;
  var now = new Date(), q = "";
  try { q = new URLSearchParams(location.search).get("theme") || ""; } catch (e) {}
  function parts(cal) {
    var opt = { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", year: "numeric" };
    var fmt = new Intl.DateTimeFormat(cal === "lunar" ? "en-u-ca-chinese" : "en-US", opt), o = {};
    fmt.formatToParts(now).forEach(function (p) { o[p.type] = p.value; });
    return { m: parseInt(o.month, 10), d: parseInt(o.day, 10), y: parseInt(o.relatedYear || o.year, 10), leap: /bis|閏/.test(o.month || "") };
  }
  function inRange(p, s, e) {
    var v = p.m * 100 + p.d, a = s[0] * 100 + s[1], b = e[0] * 100 + e[1];
    return a <= b ? (v >= a && v <= b) : (v >= a || v <= b);
  }
  var solar = parts("solar"), lunar = null;
  var ymd = solar.y + "-" + ("0" + solar.m).slice(-2) + "-" + ("0" + solar.d).slice(-2);
  try { lunar = parts("lunar"); if (isNaN(lunar.m) || lunar.leap) lunar = null; } catch (e) {}
  var season = null;
  (T.seasons || []).forEach(function (s) { if (s.months.indexOf(solar.m) >= 0) season = s; });
  var fest = null;
  (T.festivals || []).forEach(function (f) {
    if (fest) return;
    var hit;
    if (q) hit = f.id === q;
    else if (f.calendar === "date") hit = !!(f.start && ymd >= f.start && ymd <= (f.end || f.start));
    else if (f.calendar === "lunar") hit = lunar && inRange(lunar, f.start, f.end);
    else hit = inRange(solar, f.start, f.end);
    if (hit) fest = f;
  });
  var pid = (fest && fest.palette) || (q && T.palettes[q] ? q : null) || (season && season.palette);
  var pal = T.palettes[pid];
  if (pal) {
    var r = document.documentElement.style;
    Object.keys(pal).forEach(function (k) { if (k !== "name") r.setProperty("--" + k, pal[k]); });
    document.documentElement.setAttribute("data-theme", pid);
  }
  if (fest && fest.decor) document.documentElement.classList.add("decor-" + fest.decor);
  var ZOD = "鼠牛虎兔龍蛇馬羊猴雞狗豬";
  function lights() {
    var hdr = document.querySelector(".site-header"); if (!hdr) return;
    var n = 36, cols = ["#E69F00", "#56B4E9", "#D55E00", "#F0E442", "#009E73", "#CC79A7"];
    var s = '<svg viewBox="0 0 1000 34" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="M0 4';
    for (var i = 0; i < n; i++) s += " Q" + ((i + .5) * 1000 / n) + " 22 " + ((i + 1) * 1000 / n) + " 4";
    s += '" fill="none" stroke="#3a3a3a" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg><div class="bulbs">';
    for (var k = 0; k < n; k++) s += '<i style="left:' + ((k + .5) * 100 / n) + '%;background:' + cols[k % cols.length] + ';color:' + cols[k % cols.length] + ';animation-delay:' + ((k * 0.37) % 2).toFixed(2) + 's"></i>';
    var el = document.createElement("div"); el.className = "xmas-lights"; el.innerHTML = s + "</div>";
    hdr.appendChild(el);
  }
  document.addEventListener("DOMContentLoaded", function () {
    var note = document.querySelector(".theme-note");
    if (note && pal) note.textContent = "　目前配色：" + pal.name;
    if (fest && fest.decor === "lights") lights();
    if (!fest || !fest.banner) return;
    var key = "fb-" + fest.id + "-" + solar.y, closed = false;
    try { closed = sessionStorage.getItem(key) === "1"; } catch (e) {}
    if (closed && !q) return;
    var ly = lunar ? (lunar.m === 12 ? lunar.y + 1 : lunar.y) : solar.y;
    var gy = solar.m === 12 ? solar.y + 1 : solar.y;
    var text = fest.banner.replace("{zodiac}", ZOD.charAt(((ly - 4) % 12 + 12) % 12)).replace("{year}", gy);
    var bar = document.createElement("div");
    bar.className = "festive-bar"; bar.setAttribute("role", "note");
    bar.innerHTML = '<div class="wrap"><span class="fb-icon" aria-hidden="true"></span><span class="fb-text"></span><button type="button">關閉</button></div>';
    if (fest.url && /^https?:\/\//.test(fest.url)) {
      var a = document.createElement("a"); a.href = fest.url; a.target = "_blank"; a.rel = "noopener"; a.textContent = "活動資訊 ↗";
      bar.querySelector(".fb-text").after(a);
    }
    bar.querySelector(".fb-icon").textContent = fest.icon || "";
    bar.querySelector(".fb-text").textContent = text;
    bar.querySelector("button").addEventListener("click", function () {
      bar.remove(); try { sessionStorage.setItem(key, "1"); } catch (e) {}
    });
    var hdr = document.querySelector(".site-header") || document.body.firstChild;
    hdr.parentNode.insertBefore(bar, hdr);
  });
})();

# کانفیگ رانر (GitHub Runner Config)

پروژه‌ای که یک کانفیگ VPN را روی **رانر گیت‌هاب** اجرا می‌کند و لینک آن را در **آدرس دیپلوی مخزن (GitHub Pages)** نشان می‌دهد.

ساختار از پروژهٔ «ترمینال روی رانر» الگو گرفته است: رانر سرویس را بالا می‌آورد، تونل Cloudflare لینک عمومی می‌سازد، و فرانت‌اند استاتیک روی Pages همان لینک را نمایش می‌دهد.

## نحوهٔ کار

```
GitHub Actions runner
  ├─ Xray-core  (VLESS و VMess روی WebSocket، فقط روی 127.0.0.1)
  ├─ relay.mjs  (مسیریابی WebSocket + /healthz + /sub)
  └─ cloudflared (Quick Tunnel → https://xxxx.trycloudflare.com)
          │
          ▼
  لینک‌ها در شاخهٔ `config` مخزن منتشر می‌شوند (config.json و sub.txt)
          │
          ▼
  صفحهٔ GitHub Pages لینک زنده + QR را نشان می‌دهد
```

- هر بار اجرای workflow یک UUID تازه و یک آدرس تونل تازه می‌سازد.
- تا پایان زمان کار، هر `heartbeat_seconds` وضعیت «آنلاین» دوباره منتشر می‌شود.
- با توقف یا لغو کار، وضعیت «آفلاین» منتشر می‌شود؛ اگر رانر کشته شود، صفحه از روی قدیمی‌شدن ضربان، قطع را تشخیص می‌دهد.

## ساختار پروژه

```
.github/workflows/
  config-runner.yml   اجرای کانفیگ روی رانر و انتشار لینک
  pages.yml           ساخت و دیپلوی صفحه روی GitHub Pages
runner/
  start.mjs           ارکستراسیون: Xray + relay + تونل + انتشار + ضربان
  relay.mjs           سرور عمومی: مسیریابی WebSocket، /healthz، /sub
  routes.mjs          مسیرهای عمومی و پورت‌های محلی
  links.mjs           ساخت لینک‌های VLESS / VMess و بدنهٔ اشتراک
  xray.template.json  قالب کانفیگ Xray
src/                  فرانت‌اند React + MUI (نمایش لینک، QR، وضعیت)
public/config.json    حالت آفلاین پیش‌فرض
```

## راه‌اندازی

1. یک مخزن **عمومی** بسازید و محتویات این پروژه را در شاخهٔ `main` پوش کنید.
2. در مخزن به **Settings → Pages** بروید و Source را روی **GitHub Actions** بگذارید.
3. workflow «Deploy config page to GitHub Pages» با اولین پوش اجرا می‌شود و آدرس دیپلوی ساخته می‌شود.
4. به تب **Actions** بروید و workflow «Config Runner» را با **Run workflow** اجرا کنید.
5. پس از چند ثانیه، لینک‌ها در آدرس دیپلوی ظاهر می‌شوند (صفحه هر ۳۰ ثانیه خودکار بروزرسانی می‌شود).

نیازی به تعریف Secret نیست. مجوز `contents: write` در workflow برای انتشار در شاخهٔ `config` استفاده می‌شود.

### ورودی‌های workflow

| ورودی | پیش‌فرض | توضیح |
| --- | --- | --- |
| `duration_minutes` | 330 | مدت زنده‌ماندن کانفیگ (حداکثر ۳۵۰ دقیقه، محدودیت رانر گیت‌هاب) |
| `heartbeat_seconds` | 120 | فاصلهٔ انتشار مجدد وضعیت آنلاین |
| `tag` | GH-Runner | نامی که در اپ‌های کلاینت دیده می‌شود |

## استفاده

لینک یا QR هر کانفیگ را در v2rayNG، Hiddify، Streisand یا V2Box وارد کنید. لینک اشتراک (`/sub`) هر دو کانفیگ را یکجا می‌دهد.

## نکات فنی

- مسیرهای عمومی WebSocket عمداً خنثی هستند (`/ws` و `/ws2`): لبهٔ Cloudflare برای مسیر `/vmess` پاسخ 403 می‌دهد و درخواست اصلاً به رانر نمی‌رسد.
- TLS در لبهٔ Cloudflare پایان می‌یابد؛ روی رانر فقط WebSocket ساده ردوبدل می‌شود.
- شاخهٔ `config` با هر انتشار force-push می‌شود و همیشه یک commit دارد.
- صفحه ابتدا `raw.githubusercontent.com/<owner>/<repo>/config/config.json` را می‌خواند و در صورت خطا به `./config.json` برمی‌گردد.

## اجرای محلی (برای تست)

```bash
npm install
npm run build

XRAY_BIN=/path/to/xray CLOUDFLARED_BIN=/path/to/cloudflared PUBLISH=false npm run runner
```

با `PUBLISH=false` چیزی در گیت منتشر نمی‌شود و لینک‌ها فقط در لاگ چاپ می‌شوند.

## تونل پایدار Cloudflare (پیشنهادی)

Quick Tunnelهای trycloudflare.com موقتی‌اند و Cloudflare برای آن‌ها SLA یا تضمین uptime نمی‌دهد. برای hostname ثابت، یک **Named Tunnel** از نوع remotely-managed در داشبورد Cloudflare بسازید و Public Hostname آن را به سرویس `http://localhost:8080` وصل کنید.

سپس در مخزن GitHub به **Settings → Secrets and variables → Actions** بروید و این دو مقدار را تنظیم کنید:

- Repository secret با نام `CLOUDFLARE_TUNNEL_TOKEN`: توکن همان Named Tunnel.
- Repository variable با نام `CLOUDFLARE_TUNNEL_URL`: آدرس عمومی ثابت، مانند `https://vpn.example.com`.

پس از تنظیم هر دو مقدار، workflow به‌صورت خودکار Named Tunnel را اجرا و `/healthz` را از بیرون بررسی می‌کند. توکن فقط از طریق متغیر محیطی به `cloudflared` داده می‌شود و در لاگ چاپ نمی‌شود. اگر هیچ‌کدام تنظیم نشوند، workflow از Quick Tunnel استفاده می‌کند؛ در آن حالت، اگر hostname موقت منتشر نشود، حداکثر تا تعداد تلاش‌های تنظیم‌شده با backoff یک hostname تازه امتحان می‌شود. تنظیم‌کردن فقط یکی از دو مقدار، به‌عنوان پیکربندی ناقص رد می‌شود.

## محدودیت‌ها

- کانفیگ فقط تا پایان زمان workflow زنده است (حداکثر حدود ۶ ساعت).
- آدرس Quick Tunnel هر بار عوض می‌شود، پس لینک قبلی بعد از هر اجرا از کار می‌افتد.
- استفاده از رانرهای گیت‌هاب برای این کار ممکن است خلاف شرایط استفادهٔ گیت‌هاب باشد؛ مسئولیت استفاده با خودتان است.

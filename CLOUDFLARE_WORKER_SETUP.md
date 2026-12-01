# راه‌اندازی دریافت دستی قیمت‌ها برای همه کاربران

این راهکار توکن GitHub را فقط در Cloudflare نگه می‌دارد. کاربران صفحه پورتفوی هیچ توکن یا رمز مشترکی وارد نمی‌کنند؛ هنگام درخواست، تأیید امنیتی Cloudflare Turnstile نمایش داده می‌شود.

## ۱) ساخت Worker
1. در Cloudflare Dashboard وارد **Workers & Pages → Create → Worker** شوید.
2. نامی مثل `option-price-refresh` انتخاب کنید و Deploy اولیه را انجام دهید.
3. در بخش **Edit code**، تمام کد فایل `worker.js` مخزن را جایگزین کد پیش‌فرض کنید و Deploy کنید.
4. در **Settings → Variables and Secrets** این موارد را اضافه کنید:
   - Secret با نام `GITHUB_TOKEN`: یک Fine-grained PAT جدید از GitHub.
   - Secret با نام `TURNSTILE_SECRET_KEY`: کلید محرمانه Turnstile که در مرحله بعد می‌گیرید.
   - Variable با نام `ALLOWED_ORIGIN`: مقدار دقیق `https://reza681.github.io` (بدون مسیر `/option` و بدون اسلش انتهایی).
5. آدرس Worker را کپی کنید؛ شبیه `https://option-price-refresh.<account>.workers.dev` خواهد بود.

## ۲) ساخت کلیدهای Turnstile
1. در Cloudflare Dashboard بخش **Turnstile** را باز کنید و Add widget بزنید.
2. نامی مثل `option-portfolio` بدهید و hostname مجاز را `reza681.github.io` قرار دهید.
3. حالت Managed را انتخاب و widget را بسازید.
4. **Site Key** عمومی است و بعداً در فایل صفحه قرار می‌گیرد.
5. **Secret Key** محرمانه است؛ آن را فقط در Worker به‌عنوان Secret با نام `TURNSTILE_SECRET_KEY` ذخیره کنید. در چت یا فایل HTML قرار ندهید.

## ۳) دسترسی توکن موجود در Cloudflare
برای این روش، کاربر برنامه هیچ توکنی وارد نمی‌کند. Worker از همان Secret موجود با نام `GITHUB_TOKEN` برای هر دو کار استفاده می‌کند؛ بنابراین لازم نیست توکن جداگانه‌ای برای همگام‌سازی موقعیت‌ها بسازید.

توکن Fine-grained فعلی را در GitHub ویرایش کنید (یا در صورت امکان ویرایش نبود، یک توکن جایگزین بسازید):
- Resource owner: `reza681`
- Repository access: **Only select repositories** و هر دو مخزن `option` و `option1` را انتخاب کنید.
- Repository permissions → **Actions: Read and write** برای اجرای workflow قیمت‌ها.
- Repository permissions → **Contents: Read and write** برای نوشتن فایل‌های `option1/data.json` و `option1/portfolio.json`.
- تاریخ انقضا داشته باشد.

پس از ذخیره تغییرات توکن، Secret موجود `GITHUB_TOKEN` را در تنظیمات Worker با مقدار توکن به‌روز جایگزین کنید. توکن را در HTML، چت یا مرورگر کاربران قرار ندهید. توکنی که قبلاً در چت افشا شده را لغو کنید و دیگر استفاده نکنید.

## ۴) ارسال موقعیت‌ها بدون توکن در مرورگر
دکمهٔ «ارسال به ابر» در برنامه، توکن جداگانه‌ای از کاربر نمی‌گیرد. درخواست پس از تأیید Turnstile به Worker فرستاده می‌شود و Worker از همان Secret سمت سرور `GITHUB_TOKEN` برای نوشتن `option1/data.json` و `option1/portfolio.json` استفاده می‌کند. بنابراین کاربران فقط نام نمایشی اختیاری را وارد می‌کنند و هیچ توکنی در مرورگر یا برنامه ذخیره نمی‌شود.

## ۵) اتصال صفحه
پس از آماده شدن Worker و Turnstile، دو مقدار عمومی را در ابتدای تابع تنظیمات فایل `portfolio-pie.html` قرار می‌دهیم:
- `PRICE_REFRESH_WORKER_URL`: آدرس Worker
- `PRICE_REFRESH_TURNSTILE_SITE_KEY`: Site Key

این دو مقدار محرمانه نیستند. کاربران فقط روی «بروزرسانی قیمت‌ها» می‌زنند و تأیید امنیتی را انجام می‌دهند. صفحه پس از dispatch تا ۲ دقیقه منتظر می‌ماند تا زمان `updatedAt` در `prices.json` واقعاً جلو برود.

## ۶) انتشار نسخهٔ جدید Worker برای همگام‌سازی موقعیت‌ها
پس از دریافت تغییرات جدید مخزن، در Cloudflare Dashboard وارد Worker شوید، کد فعلی را با محتوای تازهٔ فایل `worker.js` جایگزین کنید و **Deploy** بزنید. متغیرهای `ALLOWED_ORIGIN` و Secretهای `GITHUB_TOKEN` و `TURNSTILE_SECRET_KEY` باید حفظ شوند. Worker جدید سه action دارد: `refresh-prices`، `sync-positions` و `sync-portfolio`. صفحه `portfolio-pie.html` نیز با action جدید، فایل `option1/portfolio.json` را بدون توکن مرورگر ارسال می‌کند. توکن فقط در Secret سمت Cloudflare می‌ماند؛ برنامه و کاربران برای ارسال نیازی به ورود توکن ندارند.

## نکته
CORS به‌تنهایی کنترل دسترسی نیست؛ به همین دلیل Worker درخواست‌های هر دو action را فقط پس از اعتبارسنجی Turnstile می‌پذیرد. برای کنترل مصرف بیشتر، می‌توانید در Cloudflare برای مسیر Worker یک Rate Limiting Rule هم تعریف کنید.

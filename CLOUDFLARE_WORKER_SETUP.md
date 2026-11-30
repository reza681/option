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

## ۳) ساخت توکن GitHub
یک Fine-grained personal access token جدید بسازید:
- Resource owner: `reza681`
- Repository access: Only select repositories → `option`
- Repository permissions → Actions: **Read and write**
- تاریخ انقضا تعیین کنید.
توکن را فقط در Worker Secret با نام `GITHUB_TOKEN` قرار دهید. توکنی که قبلاً در چت فرستاده شد را لغو کنید و از آن استفاده نکنید.

## ۴) اتصال صفحه
پس از آماده شدن Worker و Turnstile، دو مقدار عمومی را در ابتدای تابع تنظیمات فایل `portfolio-pie.html` قرار می‌دهیم:
- `PRICE_REFRESH_WORKER_URL`: آدرس Worker
- `PRICE_REFRESH_TURNSTILE_SITE_KEY`: Site Key

این دو مقدار محرمانه نیستند. کاربران فقط روی «بروزرسانی قیمت‌ها» می‌زنند و تأیید امنیتی را انجام می‌دهند. صفحه پس از dispatch تا ۲ دقیقه منتظر می‌ماند تا زمان `updatedAt` در `prices.json` واقعاً جلو برود.

## نکته
CORS به‌تنهایی کنترل دسترسی نیست؛ به همین دلیل Worker توکن GitHub را فقط پس از اعتبارسنجی Turnstile به کار می‌گیرد. برای کنترل مصرف بیشتر، می‌توانید در Cloudflare برای مسیر Worker یک Rate Limiting Rule هم تعریف کنید.

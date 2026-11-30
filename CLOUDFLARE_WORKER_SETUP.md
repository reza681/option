# راه‌اندازی امن دریافت دستی قیمت‌ها

این Worker توکن GitHub را سمت سرور نگه می‌دارد و با کلیک روی «بروزرسانی قیمت‌ها»، اجرای workflow دریافت قیمت ره‌آورد را شروع می‌کند. توکن GitHub هرگز وارد مرورگر نمی‌شود.

## ۱) ساخت Worker در Cloudflare

1. وارد داشبورد Cloudflare شوید: Workers & Pages → Create → Worker.
2. نام Worker را مثلاً `option-price-refresh` بگذارید و فایل `worker.js` همین مخزن را در ویرایشگر Worker کپی کنید.
3. در Settings → Variables and Secrets این دو مقدار را به‌صورت **Secret** اضافه کنید:
   - `GITHUB_TOKEN`: یک Fine-grained personal access token از GitHub.
   - `REQUEST_SECRET`: یک رشته تصادفی بلند (حداقل 32 کاراکتر). همین مقدار را بعداً در صفحه پورتفوی وارد می‌کنید.
4. در Variables مقدار متنی `ALLOWED_ORIGIN` را برابر origin سایت Pages بگذارید. برای سایت پروژه‌ای این مخزن معمولاً `https://reza681.github.io` است (بدون مسیر `/option` و بدون اسلش انتهایی).
5. Deploy کنید و آدرس Worker را کپی کنید.

## ۲) ساخت توکن GitHub

GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens:
- Resource owner: `reza681`
- Repository access: Only select repositories → `option`
- Repository permissions: **Actions: Read and write**
- تاریخ انقضا تعیین کنید و توکن را فقط در Secret با نام `GITHUB_TOKEN` در Cloudflare قرار دهید.

## ۳) اتصال صفحه پورتفوی

در سایت پورتفوی روی «بروزرسانی قیمت‌ها» بزنید. بار اول آدرس Worker و همان `REQUEST_SECRET` را درخواست می‌کند و در مرورگر همان دستگاه ذخیره می‌کند. این secret مجوز GitHub نیست؛ توکن GitHub فقط در Cloudflare می‌ماند.

پس از کلیک، Worker workflow را dispatch می‌کند و صفحه تا ۲ دقیقه منتظر انتشار `prices.json` تازه می‌ماند. زمان قیمت فقط وقتی تازه محسوب می‌شود که فایل جدید واقعاً منتشر شده باشد.

## نکات امنیتی
- توکن GitHub را در صفحه، localStorage یا چت وارد نکنید.
- `REQUEST_SECRET` را محرمانه نگه دارید؛ برای عوض کردنش Worker Secret و تنظیم ذخیره‌شده در مرورگر را هم‌زمان به‌روزرسانی کنید.
- CORS فقط origin تعریف‌شده در `ALLOWED_ORIGIN` را مجاز می‌کند؛ این جایگزین secret نیست.

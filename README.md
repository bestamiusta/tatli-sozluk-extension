# Tatlı Sözlük Cookie Sync (Chrome MV3)

Bu eklenti, tarayıcıdaki `eksisozluk.com` cookie’lerini (HttpOnly dahil) okuyup Tatlı Sözlük backend’ine `PUT /api/session` ile gönderir. Bot korumasını aşmaz; yalnızca sizin tarayıcı oturumunuzu senkronize eder.

## Kurulum (Load unpacked)

1. Chrome’da `chrome://extensions` açın.
2. **Developer mode** açık olsun.
3. **Load unpacked** → bu klasörü seçin: `tatli-sozluk-extension`.
4. Eklenti kartındaki **Details → Extension options** (veya popup’taki Ayarlar) ile:
   - **API base URL:** `https://tatli-sozluk-backend-production.up.railway.app`
   - **ADMIN_TOKEN:** Railway `tatli-sozluk-backend` servisindeki değer
5. [eksisozluk.com](https://eksisozluk.com) adresini bu tarayıcıda açın (giriş yapmış oturum tercih edilir).
6. Eklenti ikonuna tıklayıp **Cookie’yi senkronize et**.
7. Doğrulama: [API status](https://tatli-sozluk-backend-production.up.railway.app/api/status) → `sessionConfigured: true`, `sessionHealthy: true`.

## Ne yapar?

- **Sync:** Cookie’leri hemen backend’e yazar ve refresh tetikler.
- **Şimdi kontrol et / 30 dk alarm:** `/api/status` unhealthy ise otomatik sync.
- Cookie yoksa veya token eksikse popup’ta net hata gösterir.

## Güvenlik

- `ADMIN_TOKEN` yalnızca sizin makinenizde (`chrome.storage.local`) saklanır; repoya koymayın, paylaşmayın.
- Eklenti kişisel / unpacked kullanım içindir (Chrome Web Store yayını yok).
- Yalnızca kendi Ekşi oturumunuzu kullanın.

## Özel API URL

Manifest’teki `host_permissions` production Railway host’unu içerir. Farklı bir API host’u kullanacaksanız `manifest.json` içine o origin’i ekleyip eklentiyi yeniden yükleyin.

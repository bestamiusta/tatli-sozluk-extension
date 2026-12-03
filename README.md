# Tatlı Sözlük Cookie Sync (Chrome MV3)

Ekşi gündemini **sizin tarayıcınızdan** (IP + cookie) çeker ve Tatlı Sözlük backend’ine `PUT /api/ingest` ile gönderir.

Neden böyle? Cookie’yi Railway sunucusuna yapıştırıp oradan istek atmak genelde **HTTP 403** ile reddedilir (bot koruması IP’ye bağlıdır). Bu eklenti HTML’i yerelde alır, sunucu sadece parse + Mongo yazar.

**Repo:** https://github.com/bestamiusta/tatli-sozluk-extension  
**İndir (zip):** https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest

## Kurulum

1. [Son sürüm zip’ini indirin](https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest) ve açın (veya bu klasörü kullanın).
2. `chrome://extensions` → **Developer mode** → **Load unpacked**.
3. Options: API URL + `ADMIN_TOKEN`.
4. [eksisozluk.com](https://eksisozluk.com) açın (challenge varsa geçin).
5. Popup → **Gündemi senkronize et** (birkaç saniye sürer; 10 başlık sayfası çekilir).
6. [Status](https://tatli-sozluk-backend-production.up.railway.app/api/status) → `sessionHealthy: true`, frontend’de başlıklar.

Eski sürüm yüklüyse **Reload** veya 1.1.0 zip ile yeniden yükleyin.

## Güvenlik

- `ADMIN_TOKEN` yalnızca sizin makinenizde saklanır.
- Kişisel / unpacked kullanım.

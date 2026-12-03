# Tatlı Sözlük Cookie Sync (Chrome MV3)

Bu eklenti, tarayıcıdaki `eksisozluk.com` cookie’lerini (HttpOnly dahil) okuyup Tatlı Sözlük backend’ine `PUT /api/session` ile gönderir. Bot korumasını aşmaz; yalnızca sizin tarayıcı oturumunuzu senkronize eder.

**Repo:** https://github.com/bestamiusta/tatli-sozluk-extension  
**İndir (zip):** https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest

## Kurulum

### A) Zip ile (önerilen)

1. [Son sürüm zip’ini indirin](https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest/download/tatli-sozluk-extension-v1.0.0.zip) ve açın.
2. Chrome’da `chrome://extensions` açın.
3. Sağ üstte **Developer mode** açık olsun.
4. **Load unpacked** → açılan `tatli-sozluk-extension` klasörünü seçin (`manifest.json` bu klasörün kökünde olmalı).
5. Eklenti kartında **Details → Extension options**:
   - **API base URL:** `https://tatli-sozluk-backend-production.up.railway.app`
   - **ADMIN_TOKEN:** Railway `tatli-sozluk-backend` servisindeki değer
6. [eksisozluk.com](https://eksisozluk.com) adresini bu tarayıcıda açın.
7. Toolbar’daki eklenti ikonuna tıklayıp **Cookie’yi senkronize et**.
8. Doğrulama: [API status](https://tatli-sozluk-backend-production.up.railway.app/api/status) → `sessionHealthy: true`.

### B) Bu makinedeki klasörden

```text
/Users/bestamius/tatli-sozluk/tatli-sozluk-extension
```

Aynı şekilde **Load unpacked** ile bu yolu seçin.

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

## Geliştirme

```bash
# zip yeniden üret
rm -rf dist && mkdir -p dist/tatli-sozluk-extension
rsync -a --exclude dist --exclude .git --exclude .DS_Store ./ dist/tatli-sozluk-extension/
(cd dist && zip -r tatli-sozluk-extension-v1.0.0.zip tatli-sozluk-extension)
```

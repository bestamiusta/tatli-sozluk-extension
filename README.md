# Tatlı Sözlük Cookie Sync (Chrome MV3)

Ekşi gündemini **sizin tarayıcınızdan** (IP + cookie) çeker ve Tatlı Sözlük backend’ine yazar.

Neden böyle? Cookie’yi Railway sunucusuna yapıştırıp oradan istek atmak genelde **HTTP 403** ile reddedilir. Bu eklenti HTML’i yerelde alır; sunucu parse + Mongo yazar.

**Repo:** https://github.com/bestamiusta/tatli-sozluk-extension  
**İndir (zip):** https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest

## Kurulum

1. [Son sürüm zip’ini indirin](https://github.com/bestamiusta/tatli-sozluk-extension/releases/latest) ve açın.
2. `chrome://extensions` → **Developer mode** → **Load unpacked**.
3. Options: API URL + `ADMIN_TOKEN` (+ isteğe bağlı poll aralığı / paralellik).
4. [eksisozluk.com](https://eksisozluk.com) açın (challenge varsa geçin).
5. Popup → **Tam senkronize et** (ilk dolum) veya arka planın ~1 dk’da bir canlı tick’ini bekleyin.
6. Chrome + eklenti açık kaldığı sürece gündem sık güncellenir; kapalıysa veri donar.

Takılı “çalışıyor” durumu: popup → **Takılı sync’i sıfırla**.

## Yakın-canlı davranış

- **Gündem tick (~1 dk):** `/basliklar/gundem` → `PUT /api/agenda`; sıra/entryCount diff.
- **Kuyruk:** yeni başlık → full şükela; count artışı / stale → light (dailynice + son kronolojik) merge.
- **Paralel:** varsayılan 2 başlık (Options’tan 1–3).
- Frontend kendi API’sini ~45 sn’de bir (sekme görünürken) yeniler.

## Güvenlik

- `ADMIN_TOKEN` yalnızca sizin makinenizde saklanır.
- Kişisel / unpacked kullanım.

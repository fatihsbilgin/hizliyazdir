# HızlıYazdır — Gizli & Anlık Çıktı

Telefonunuzdan bilgisayarınıza **uçtan uca şifreli (WebRTC P2P)**, sunucusuz ve kayıt tutmadan anında fotoğraf ve PDF yazdırma aracı.

## Özellikler
- **Üyelik ve sunucu kaydı yok:** Belgeler doğrudan telefonunuzdan tarayıcınıza aktarılır, sekme kapandığında bellekten silinir.
- **Fotoğraf & PDF desteği:** JPG, PNG, WEBP, GIF ve çok sayfalı PDF dosyaları (25 MB'a kadar) desteklenir.
- **Akıllı aktarım:** Büyük dosyalar parçalı (chunked) gönderilir, büyük fotoğraflar baskı kalitesi korunarak otomatik optimize edilir ve alıcı onayı (`ACK`) ile doğrulanır.
- **Temiz yazdırma:** Fotoğraflar ve çok sayfalı PDF'ler üst/alt URL bilgisi olmadan tek seferde yazdırılabilir.

## Geliştirme (CSS Derleme)
```bash
npx tailwindcss@3 -i ./src/input.css -o ./styles.css --minify
```

# Operasyon Merkezi

OSIRIS'in haritasına eklenen ikinci katman: geçmiş kaydı, alarmlar, Türkiye kaynakları, analiz, araştırma araçları ve vaka dosyaları. Sağdaki **OPS** düğmesiyle açılır; **Ctrl+K** komut menüsüdür.

## Kurulum

```bash
npm install
npm run build
npm run ops        # OSIRIS + tarama servisi, http://localhost:3000
```

Geliştirirken `npm run ops:dev`. İlk çalıştırma `.env.local` dosyasını hazırlar; var olan satırlara dokunmaz. Node.js 22.13 veya üstü gerekir.

Uçak ve gemi konumları 10 dakikada bir, yalnızca OSIRIS çalışırken kaydedilir. Veriler `.data/ops.db` dosyasındadır; varsayılan saklama süresi Sistem sekmesinden değişir.

## Kim erişebilir

Operasyon Merkezi dosyalara yazar, mesaj gönderir ve notlarınızı tutar. Bu yüzden yalnızca bu bilgisayardan açılır. Yerel ağdan kullanmak için `.env.local` içine uzun bir `OPS_TOKEN` yazıp `npm run start:lan` çalıştırın; parolayı Sistem sekmesi sorar. Docker'da `OPS_TOKEN` her zaman gerekir. Trafik şifreli değildir: internete açacaksanız önüne HTTPS koyun.

## İsteğe bağlı ayarlar (`.env.local`)

| Ne için | Değişken |
|---|---|
| Dünya geneli canlı gemiler (anahtarsız yalnızca Baltık çevresi) | `AIS_API_KEY` (aisstream.io, ücretsiz) |
| Telegram alarmı | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |
| Discord alarmı | `DISCORD_WEBHOOK_URL` |
| E-posta alarmı | `SMTP_URL`, `ALERT_EMAIL_TO` |
| Home Assistant / MQTT | `MQTT_URL` |
| Çeviri ve brifing özeti | `OLLAMA_MODEL` (yerel) veya `GEMINI_API_KEY_1` |
| İnternet kesintileri | `CLOUDFLARE_API_TOKEN` (ücretsiz) |
| Etkin taramaya izinli hedefler | `RECON_ALLOW=ornek.com,10.0.0.0/24` |

Tarama servisi port, başlık ve zafiyet taramalarını yalnızca `RECON_ALLOW` listesindeki hedeflerde yapar. Listeye yalnızca sahibi olduğunuz veya yazılı izniniz bulunan sistemleri ekleyin.

## Kendi veri kaynağınız

`plugins/` klasörüne bir JSON dosyası koyun; kod yazmak gerekmez. Çalışan örnek: `plugins/example.json.disabled` (sonundaki `.disabled` silinince açılır).

```json
{
  "id": "emsc_m4",
  "label": "EMSC M4+",
  "url": "https://www.seismicportal.eu/fdsnws/event/1/query?limit=100&format=json&minmag=4",
  "refreshMinutes": 10,
  "fields": { "title": "flynn_region", "id": "unid", "time": "time" }
}
```

GeoJSON yanıtlarda konum kendiliğinden okunur. Düz JSON listelerinde `"list": "data.items"` listeyi, `fields` içindeki `lat` ve `lng` konumu gösterir. Hatalı eklenti Sistem sekmesinde nedeniyle görünür.

## Orijinal projeden güncelleme almak

```bash
npm run sync:upstream
```

Yeni commit'leri birleştirir. Çakışma olursa her şeyi eski hâline döndürür ve elle bakılacak dosyaları yazar. Eklenen kodun neredeyse tamamı `src/ops/` altında olduğu için çakışma azdır.

## Bilinen sınırlar

- **MGM uyarıları yok:** MGM otomatik erişime izin vermiyor. Yerine Open-Meteo tahminlerinden hesaplanan il riski var; resmî uyarı değildir.
- **Türkiye kameraları yok:** İBB kamera adresleri görüntü vermiyor.
- **Barajlar:** yalnızca İzmir. İSKİ otomatik erişimi reddediyor, İBB veri kümesi güncel değil.
- **Toplu taşıma:** Türkiye'den yalnızca İETT otobüsleri.
- **NOTAM:** ABD geçici uçuş kısıtlamaları ve dünya geneli SIGMET. Ücretsiz dünya NOTAM kaynağı yok.
- **Radyasyon:** yalnızca Almanya ölçüm ağı. **Yıldırım:** Avrupa, Afrika ve Orta Doğu.
- GPS karıştırma, yangın yayılması, etkilenen nüfus, daire çizen uçak ve karanlık gemi sonuçları çıkarımdır, kesin tespit değildir.

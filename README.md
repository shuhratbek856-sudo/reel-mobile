# Reel Mobile (A-variant)

Video yuklab oluvchi Android ilova - **hammasi telefon ichida**: Python, yt-dlp va ffmpeg APK ichida. Kompyuter, LAN server yoki internet ulanishi (yuklash uchun faqat saytga kirish) shart emas.

## Nima ishlaydi
- Instagram / YouTube / TikTok / X / Pinterest havolalarini telefonning o'zida yuklaydi
- YouTube HD: DASH oqimlarini ichki ffmpeg bilan birlashtiradi (av1+opus -> mp4)
- Instagram-dan "Ulashish > Reel" bilan havola avtomatik keladi
- Kutubxona, audio/video ajratish, o'chirish (.trash), duplicate blok
- GitHub Releases orqali o'zini avto-yangilaydi

## Qurish
```powershell
gradle assembleArm64Release   # app/build/outputs/apk/arm64/release/app-arm64-release.apk
```
Payload (tmxlib.zip, jniLibs/*.so) pack_payload.py bilan Termux'dan yig'iladi.

## Auto-update
Ilova `reel-mobile` repo'sining `releases/latest/download/app.json` faylini tekshiradi va katta versionCode bo'lsa APK'ni yuklaydi.

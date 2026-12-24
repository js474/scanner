# Scanner

Dokumenten-Scanner als Web-App. Läuft im Browser auf dem Handy, lässt sich auf den
Homescreen legen und verhält sich dann wie eine normale App. Kein Server, keine
Konten, keine externen Bibliotheken. Alle Bilder bleiben auf dem Gerät.

## Was sie kann

- Kamera-Livebild mit automatischer Seitenerkennung, das erkannte Blatt wird grün umrandet
- Auto-Auslöser: Sobald das Blatt im Bild steht und ruhig gehalten wird, wird ausgelöst und
  direkt auf die nächste Seite gewartet. Umschaltbar auf manuellen Auslöser
- Perspektivkorrektur, der Hintergrund wird weggeschnitten
- Ecken nachträglich mit dem Finger korrigierbar
- Drei Modi: Farbe, Grau, S/W mit lokaler Schwellwertbildung
- Beliebig viele Seiten, einzeln löschbar
- Export als mehrseitiges PDF (A4) oder als JPG bei einer Seite
- Teilen über das System-Teilen-Menü: Drive, Mail, WhatsApp, Slack, Dropbox, Dateien
- Gescannte Seiten überleben das Schließen der App (IndexedDB)
- Offlinefähig über Service Worker

## Technik

Eine HTML-Datei, eine JS-Datei, kein Build-Schritt, keine Abhängigkeiten.

- Seitenerkennung: Graustufen, Otsu-Schwellwert in zwei Stufen, morphologisches Schließen,
  größte zusammenhängende Fläche, konvexe Hülle, Viereck mit maximaler Fläche.
  Rund 3 ms pro Frame bei 260 px Analysebreite
- Entzerrung: Homographie über 4 Punkte, bilineare Abtastung, längste Kante max. 1700 px
- S/W: Integralbild für lokale Mittelwerte, adaptiver Schwellwert
- PDF: direkt geschrieben, JPEG als DCTDecode eingebettet, keine PDF-Bibliothek

## Installation auf dem Handy

**iPhone:** Seite in Safari öffnen, Teilen-Symbol, "Zum Home-Bildschirm".
Kamerazugriff beim ersten Start erlauben.

**Android:** Seite in Chrome öffnen, Menü, "App installieren" oder "Zum Startbildschirm".

Die Seite muss über https laufen, sonst gibt der Browser die Kamera nicht frei.

## Lokal testen

```
python3 -m http.server 8000
```

Dann `http://localhost:8000` öffnen. localhost gilt dem Browser als sicher,
die Kamera funktioniert dort auch ohne https.

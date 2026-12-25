# Scanner

Dokumenten-Scanner als Web-App. Läuft im Browser auf dem Handy, lässt sich auf den
Homescreen legen und verhält sich dann wie eine normale App. Kein Server, keine
Konten, keine externen Bibliotheken. Alle Bilder bleiben auf dem Gerät.

## Was sie kann

- Kamera-Livebild mit automatischer Seitenerkennung, das erkannte Blatt wird grün umrandet
- Auto-Auslöser: Sobald das Blatt im Bild steht und ruhig gehalten wird, wird ausgelöst und
  direkt auf die nächste Seite gewartet. Umschaltbar auf manuellen Auslöser
- Perspektivkorrektur mit echtem Seitenverhältnis: Das wird aus der Homographie
  bestimmt (Verfahren Zhang/He), nicht aus den Kantenlängen im Foto. Sonst sind
  Schrägaufnahmen im Ergebnis gestreckt
- Wird kein Blatt erkannt, öffnet sich der Zuschnitt mit Hinweis, statt stillschweigend
  das ganze Foto zu speichern
- Ecken nachträglich mit dem Finger korrigierbar
- Drei Modi: Farbe, Grau, S/W mit lokaler Schwellwertbildung
- Beliebig viele Seiten, einzeln löschbar
- Automatische Benennung: Die erste Seite wird per OCR gelesen, daraus entsteht ein Name
  aus Datum, Absender und Betreff, zum Beispiel "2026-03-14 Stadtwerke Kempten GmbH
  Jahresabrechnung Strom 2025". Immer von Hand änderbar
- Export als mehrseitiges PDF (A4) oder als JPG bei einer Seite
- Teilen mit einem Tipp direkt vom Kamerabildschirm. Das PDF wird nach jeder Seite im
  Hintergrund gebaut, das System-Teilen-Menü geht sofort auf: Drive, Mail, WhatsApp,
  Slack, Dropbox, Dateien
- Gescannte Seiten überleben das Schließen der App (IndexedDB)
- Offlinefähig über Service Worker

## Technik

Eine HTML-Datei, eine JS-Datei, kein Build-Schritt, keine Abhängigkeiten.

- Seitenerkennung über Kanten, nicht über Helligkeit (detect.js): Sobel, Hough-Linien
  gewichtet mit der Gradientenrichtung, daraus Vierecke. Jeder Kandidat wird geprüft auf
  Kantenbelegung aller vier Seiten, Helligkeitssprung innen gegen außen an jeder Seite,
  Papier direkt innerhalb jeder Kante und Einheitlichkeit der Innenfläche.
  Rund 16 ms pro Frame bei 185x400 Analysegröße.
  Helligkeit allein reicht nicht: Auf einem hellen Holztisch ist der Tisch fast so hell
  wie das Blatt, ein Schwellwert fasst dann beides zu einer Fläche zusammen
- Entzerrung: Homographie über 4 Punkte, bilineare Abtastung, längste Kante max. 1700 px
- S/W: Integralbild für lokale Mittelwerte, adaptiver Schwellwert
- PDF: direkt geschrieben, JPEG als DCTDecode eingebettet, keine PDF-Bibliothek
- OCR: Tesseract 6 mit deutschem Modell, komplett im Repo unter vendor/, kein CDN.
  Gelesen wird nur das obere Drittel der ersten Seite, rund 0,3 bis 0,6 s auf dem Desktop.
  Der Download von rund 5 MB passiert einmal beim ersten Scan und wird danach gecacht.
  Alles läuft lokal im Browser, es wird kein Bild und kein Text irgendwohin gesendet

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

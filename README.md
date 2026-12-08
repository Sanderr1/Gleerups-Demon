# Gleerups Facit

Ett Tampermonkey-userscript som visar rätta svar (facit) för övningar i Gleerups Portal.

## Installation

1. Installera [Tampermonkey](https://www.tampermonkey.net/) i Chrome, Edge eller Firefox.
2. Klicka på installationslänken: **[gleerups-facit.user.js](https://raw.githubusercontent.com/Sanderr1/Gleerups-Demon/main/gleerups-facit.user.js)**
3. Godkänn installationen i Tampermonkey.
4. Logga in på [Gleerups Portal](https://gleerupsportal.se/) och öppna en övning.

Knappen **Facit** dyker upp längst ner till höger. Klicka på den eller tryck **Alt+A**.

## Användning

- **Alt+A** visar eller gömmer facit. När panelen är öppen göms allt – panel, knapp och gröna markeringar. Tryck igen för att visa.
- Knappen **Dölj facit** gör samma sak. Krysset stänger bara panelen och lämnar kvar den lilla Facit-knappen.
- Panelen listar alla frågor i övningen tillsammans med rätt svar.
- Frågan du har öppen markeras och panelen scrollar automatiskt till den.
- Rätt svarsalternativ markeras direkt i övningen.
- Luckor visar rätt svar som platshållare, och hotspot-frågor visar det rätta området på bilden.
- På långa skrivfrågor finns knappen **Kopiera frågan**. Den kopierar en färdig ChatGPT-prompt med frågan, en instruktion att svara med 10–50 ord på enkel svenska och läromedlets svar som underlag.

## Stödda frågetyper

- Ett eller flera svarsalternativ
- Bildfrågor
- Fyll i luckor och tabeller
- Markera i bild (hotspot)
- Matcha
- Ordna i rätt ordning
- Bygg en mening
- Långt svar / essä
- Rätta en text

## Integritet

Skriptet använder din redan inloggade Gleerups-session och hämtar övningens data från `gleerupsportal.se`. Inga cookies eller tokens lagras i skriptet, och ingen data skickas till någon annan server.

## Ansvarsfriskrivning

Projektet är inte affilierat med Gleerups. Använd på eget ansvar.

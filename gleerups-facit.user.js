// ==UserScript==
// @name         Gleerups Facit
// @namespace    https://github.com/Sanderr1/Gleerups-Demon
// @version      1.2.0
// @description  Visar rätta svar (facit) för övningar i Gleerups läromedel. Växla med knappen eller Alt+A.
// @author       Sanderr1
// @match        https://gleerupsportal.se/*
// @match        https://*.gleerupsportal.se/*
// @homepageURL  https://github.com/Sanderr1/Gleerups-Demon
// @supportURL   https://github.com/Sanderr1/Gleerups-Demon/issues
// @updateURL    https://raw.githubusercontent.com/Sanderr1/Gleerups-Demon/main/gleerups-facit.user.js
// @downloadURL  https://raw.githubusercontent.com/Sanderr1/Gleerups-Demon/main/gleerups-facit.user.js
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/*
  Hur det funkar
  --------------
  Gleerups skickar redan med rätta svar i elevens övningsdata
  (GET /api/exercise-player/exercises/<id>). Skriptet läser den datan,
  visar ett facit-panel och markerar rätt svarsalternativ direkt i frågorna.

  Svaren lämnar aldrig din webbläsare. Inga cookies eller tokens skickas
  någon annanstans än till gleerupsportal.se.
*/

(() => {
  'use strict';

  if (window.__gleerupsFacitLoaded) return;
  window.__gleerupsFacitLoaded = true;

  const STORAGE_KEY = 'gleerups-facit-open-v1';
  const HOST_ID = 'gleerups-facit-host';
  const PLAYER_SELECTOR = 'section.exercise-player[id^="exercise_"]';

  const state = {
    open: readStoredOpen(),
    hidden: false,
    hasPlayers: false,
    host: null,
    root: null,
    panel: null,
    toggle: null,
    body: null,
    count: null,
    playersSig: '',
    data: new Map(),
    errors: new Map(),
    pending: new Set(),
    observer: null,
    applying: false,
    refreshTimer: 0,
    inlineTimer: 0,
    hotspotRedrawTimer: 0,
    activeTimer: 0,
    activeCard: null,
  };

  /* ------------------------------------------------------------------ */
  /* Små hjälpare                                                       */
  /* ------------------------------------------------------------------ */

  function readStoredOpen() {
    try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch { return false; }
  }

  function storeOpen(value) {
    try { localStorage.setItem(STORAGE_KEY, value ? '1' : '0'); } catch { /* ignore */ }
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function normalizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Rensar HTML från Gleerups innan det stoppas in i panelen.
   * Frågetexter får innehålla formatering och bilder, men inte skript,
   * formulär eller javascript-länkar.
   */
  function sanitizeHtml(html) {
    if (!html) return '';
    const template = document.createElement('template');
    template.innerHTML = String(html);

    template.content
      .querySelectorAll('script, style, iframe, object, embed, link, meta, form, input, textarea, select, button, video, audio, source')
      .forEach((el) => el.remove());

    template.content.querySelectorAll('*').forEach((el) => {
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value || '';
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
          continue;
        }
        if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^\s*javascript:/i.test(value)) {
          el.removeAttribute(attr.name);
        }
        if (name === 'srcdoc') el.removeAttribute(attr.name);
      }
      if (el.tagName === 'IMG') {
        el.setAttribute('loading', 'lazy');
        el.setAttribute('decoding', 'async');
      }
      if (el.tagName === 'A') {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    });

    return template.innerHTML;
  }

  function plainText(html) {
    if (!html) return '';
    const template = document.createElement('template');
    template.innerHTML = String(html);
    return normalizeText(template.content.textContent || '');
  }

  function optionText(option) {
    if (option == null) return '';
    if (typeof option === 'string') return option;
    return String(option.label ?? option.value ?? option.text ?? '');
  }

  function isWritingQuestion(question) {
    return question?.type === 'long-text' || question?.type === 'essay';
  }

  /* Gör om frågans HTML till läsbar text med radbrytningar. */
  function promptText(html) {
    if (!html) return '';
    if (!document.body) return plainText(html);

    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:700px;';
    holder.innerHTML = sanitizeHtml(html);
    document.body.appendChild(holder);
    const text = holder.innerText;
    holder.remove();

    return text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* Färdig prompt att klistra in i ChatGPT. */
  function buildGptPrompt(question) {
    const rawQuestion = question?.questionData?.questionText || '';
    const questionText = promptText(rawQuestion);
    const template = promptText(question?.questionData?.textData?.templateAnswer || '');

    const parts = [
      'Svara på frågan nedan med 10–50 ord. Skriv enkelt och naturligt, ungefär som en elev i årskurs 2 på gymnasiet. Svara bara med själva svaret.',
      '',
      'Fråga:',
      questionText || '(Frågan finns som bild i läromedlet.)',
    ];

    if (/<img\b/i.test(rawQuestion)) {
      parts.push('', 'Det finns en bild till frågan i läromedlet.');
    }

    if (template) {
      parts.push('', 'Rätt svar (använd som underlag, skriv om med egna ord):', template);
    }

    return parts.join('\n');
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fallback nedan */ }

    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Frågetyper och facit-utdragning                                    */
  /* ------------------------------------------------------------------ */

  const TYPE_LABELS = {
    'information': 'Information',
    'single-choice': 'Ett rätt svar',
    'multiple-choice': 'Flera rätt svar',
    'graphical-single-choice': 'Bildfråga',
    'graphical-multiple-choice': 'Bildfråga, flera svar',
    'fitb-text': 'Fyll i luckor',
    'fitb-table': 'Fyll i tabell',
    'hotspot': 'Markera i bild',
    'match': 'Matcha',
    'order': 'Ordna i rätt ordning',
    'build-a-sentence': 'Bygg en mening',
    'correct-a-text': 'Rätta texten',
    'long-text': 'Långt svar',
    'essay': 'Långt svar',
    'copy-text': 'Skriv av',
    'matrix': 'Matris',
    'listen-and-write': 'Lyssna och skriv',
    'watch-and-write': 'Titta och skriv',
    'image-upload': 'Ladda upp bild',
    'survey': 'Enkät',
  };

  function typeLabel(type) {
    return TYPE_LABELS[type] || type || 'Fråga';
  }

  function isChoiceType(type) {
    return type === 'single-choice'
      || type === 'multiple-choice'
      || type === 'graphical-single-choice'
      || type === 'graphical-multiple-choice';
  }

  function collectChoiceItems(questionData) {
    return questionData?.choiceData?.items || [];
  }

  /**
   * Plockar ut alla ifyllnadsfält (luckor) i den ordning de förekommer.
   * Fungerar för både fitb-text och fitb-table.
   */
  function collectBlanks(node, out = []) {
    if (!node || typeof node !== 'object') return out;

    if (Array.isArray(node)) {
      for (const item of node) collectBlanks(item, out);
      return out;
    }

    if (node.isBlank) {
      const answers = [];

      if (Array.isArray(node.correctAnswers) && node.correctAnswers.length) {
        answers.push(...node.correctAnswers.map((answer) => plainText(answer)));
      } else if (typeof node.correctAnswer === 'string' && node.correctAnswer) {
        answers.push(plainText(node.correctAnswer));
      } else if (Array.isArray(node.dropDownOptions) && Number.isInteger(node.dropDownCorrectAnswerIndex)) {
        answers.push(plainText(optionText(node.dropDownOptions[node.dropDownCorrectAnswerIndex])));
      } else if (node.type === 'check-box' && node.correctCheckboxAnswer != null) {
        answers.push(node.correctCheckboxAnswer ? 'Ja' : 'Nej');
      } else if (node.type === 'blank-pre-populated' && node.prePopulatedText) {
        answers.push(plainText(node.prePopulatedText));
      }

      const cleaned = answers.map((answer) => normalizeText(answer)).filter(Boolean);
      out.push({
        blankIndex: node.blankIndex,
        type: node.type,
        answers: cleaned.length ? cleaned : ['(valfritt svar)'],
      });
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') collectBlanks(value, out);
    }

    return out;
  }

  function answerLine(answerList) {
    return answerList.map((answer) => escapeHtml(answer)).join(' <span class="gf-or">/</span> ');
  }

  function answerLabel(text = 'Rätt svar') {
    return `<div class="gf-answer-label">${escapeHtml(text)}</div>`;
  }

  function extractAnswer(question) {
    const qd = question?.questionData || {};
    const type = question?.type || '';

    if (!type || type === 'information' || question?.hideQuestion) return null;

    /* Ett/flera val, även bildfrågor */
    if (isChoiceType(type)) {
      const items = collectChoiceItems(qd);
      const correct = items.filter((item) => item?.isCorrect);
      if (correct.length) {
        const list = correct.map((item) => `<li><span class="gf-tick">✓</span><span>${sanitizeHtml(item.text || '') || '<em>(bild)</em>'}</span></li>`).join('');
        return `${answerLabel()}<ul class="gf-options">${list}</ul>`;
      }
      return null;
    }

    /* Fyll i luckor / tabell */
    if (type === 'fitb-text' || type === 'fitb-table') {
      const blanks = collectBlanks(qd);

      if (type === 'fitb-text' && Array.isArray(qd.fitbTextData?.fitbtData)) {
        const byIndex = new Map(blanks.map((blank) => [blank.blankIndex, blank]));
        let html = '';
        for (const part of qd.fitbTextData.fitbtData) {
          if (part?.isBlank) {
            const blank = byIndex.get(part.blankIndex);
            const text = blank ? answerLine(blank.answers) : '?';
            html += `<span class="gf-blank">${text}</span>`;
          } else {
            html += sanitizeHtml(part?.text || '');
          }
        }
        return `${answerLabel()}<div class="gf-fitb-text">${html}</div>`;
      }

      if (blanks.length) {
        const list = blanks
          .map((blank, index) => `<li><span class="gf-blank-nr">Lucka ${index + 1}</span> ${answerLine(blank.answers)}</li>`)
          .join('');
        return `${answerLabel()}<ol class="gf-blank-list">${list}</ol>`;
      }
      return null;
    }

    /* Matcha */
    if (type === 'match') {
      const matchData = qd.matchData;
      const itemsA = matchData?.itemsA || [];
      const itemsB = matchData?.itemsB || [];
      if (itemsA.length && itemsB.length) {
        const byId = new Map(itemsB.map((item) => [item.id, item]));
        const pairs = itemsA
          .map((item) => {
            const other = byId.get(item.matchedId);
            if (!other) return '';
            return `<li><span class="gf-pair-a">${sanitizeHtml(item.text || '')}</span><span class="gf-arrow">→</span><span class="gf-pair-b">${sanitizeHtml(other.text || '')}</span></li>`;
          })
          .filter(Boolean);
        if (pairs.length) return `${answerLabel()}<ul class="gf-pairs">${pairs.join('')}</ul>`;
      }
      return null;
    }

    /* Ordna / bygg mening */
    if (type === 'order' || type === 'build-a-sentence') {
      const items = qd.orderData?.items;
      if (Array.isArray(items) && items.length) {
        const sorted = [...items].sort((a, b) => Number(a?.position ?? 0) - Number(b?.position ?? 0));
        if (type === 'build-a-sentence') {
          const sentence = sorted.map((item) => sanitizeHtml(item?.text || '')).join(' ');
          return `${answerLabel()}<div class="gf-sentence">${sentence}</div>`;
        }
        const list = sorted.map((item) => `<li>${sanitizeHtml(item?.text || '')}</li>`).join('');
        return `${answerLabel()}<ol class="gf-order">${list}</ol>`;
      }
      return null;
    }

    /* Markera i bild */
    if (type === 'hotspot') {
      const hotspot = qd.hotspotData;
      const areas = hotspot?.hotspotAnswers || [];
      if (areas.length && hotspot?.media?.url) {
        const areasJson = escapeHtml(JSON.stringify(areas));
        return `${answerLabel()}
          <p class="gf-hotspot-help">Det grönmarkerade området på bilden är rätt.</p>
          <div class="gf-hotspot-thumb" data-gf-areas="${areasJson}">
            <img src="${escapeHtml(hotspot.media.url)}" alt="${escapeHtml(hotspot.media.description || 'Rätt område')}">
            <div class="gf-hotspot-layer"></div>
          </div>`;
      }
      return null;
    }

    /* Rätta texten */
    if (type === 'correct-a-text') {
      const items = qd.correctATextData?.items || [];
      const corrections = items.map((item) => normalizeText(item?.markedText || '')).filter(Boolean);
      if (corrections.length) {
        return `${answerLabel()}<ul class="gf-options">${corrections.map((text) => `<li><span class="gf-tick">✓</span><span>${escapeHtml(text)}</span></li>`).join('')}</ul>`;
      }
      return null;
    }

    /* Långt svar / essä / skriv av: visa förslag på svar */
    if (type === 'long-text' || type === 'essay' || type === 'copy-text' || type === 'listen-and-write' || type === 'watch-and-write') {
      const template = qd.textData?.templateAnswer;
      if (template) return `${answerLabel('Svarsförslag')}<div class="gf-template">${sanitizeHtml(template)}</div>`;
      return '<div class="gf-note">Den här frågan rättas manuellt och har inget automatiskt facit.</div>';
    }

    /* Bilduppgift: eventuellt exempelsvar */
    if (type === 'image-upload') {
      const template = qd.imageData?.templateAnswer;
      if (template) return `${answerLabel('Svarsförslag')}<div class="gf-template">${sanitizeHtml(template)}</div>`;
      return '<div class="gf-note">Bilduppgiften rättas manuellt och har inget automatiskt facit.</div>';
    }

    /* Fallback: leta efter uppenbara rätt svar i datan */
    const fallback = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.isCorrect === true) {
        const text = node.text || node.label || node.value;
        if (text) fallback.push(String(text));
      }
      if (Array.isArray(node.correctAnswers)) {
        for (const answer of node.correctAnswers) {
          if (answer) fallback.push(String(answer));
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') walk(value);
      }
    };
    walk(qd);
    const unique = [...new Set(fallback.map((text) => normalizeText(plainText(text))).filter(Boolean))];
    if (unique.length) {
      return `${answerLabel()}<ul class="gf-options">${unique.map((text) => `<li><span class="gf-tick">✓</span><span>${escapeHtml(text)}</span></li>`).join('')}</ul>`;
    }

    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Panel-UI                                                           */
  /* ------------------------------------------------------------------ */

  const EYE_ICON = `
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path fill="currentColor" d="M12 5c-5.5 0-9.6 5.1-10.8 6.5a.8.8 0 0 0 0 1c1.2 1.4 5.3 6.5 10.8 6.5s9.6-5.1 10.8-6.5a.8.8 0 0 0 0-1C21.6 10.1 17.5 5 12 5Zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z"/>
    </svg>`;

  async function handlePanelCopy(event) {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest('[data-gf-copy]');
    if (!button) return;

    event.preventDefault();
    event.stopPropagation();

    const card = button.closest('.gf-q');
    if (!card) return;

    const data = state.data.get(card.dataset.gfPlayer);
    const question = data?.questions?.find((candidate) => candidate.id === card.dataset.gfQid);
    if (!question) return;

    const copied = await copyTextToClipboard(buildGptPrompt(question));
    const label = button.querySelector('.gf-copy-label');
    if (!label) return;

    label.textContent = copied ? 'Kopierat!' : 'Kunde inte kopiera';
    button.classList.toggle('gf-copied', copied);

    window.clearTimeout(button._gfCopyTimer);
    button._gfCopyTimer = window.setTimeout(() => {
      label.textContent = 'Kopiera frågan';
      button.classList.remove('gf-copied');
    }, 1800);
  }

  function ensureUI() {
    if (state.host) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    document.body.appendChild(host);

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host {
          all: initial;
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          pointer-events: none;
          font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          color: #0f172a;
        }
        * { box-sizing: border-box; }
        .gf-toggle {
          position: fixed;
          right: 18px;
          bottom: 18px;
          display: inline-flex;
          align-items: center;
          gap: 8px;
          height: 46px;
          padding: 0 16px 0 14px;
          border: 1px solid rgba(255,255,255,.14);
          border-radius: 999px;
          background: #111827;
          color: #f8fafc;
          font: 600 15px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          box-shadow: 0 10px 30px rgba(15, 23, 42, .35), 0 2px 6px rgba(15, 23, 42, .25);
          cursor: pointer;
          pointer-events: auto;
          transition: transform .15s ease, background .15s ease, box-shadow .15s ease;
        }
        .gf-toggle:hover { transform: translateY(-1px); background: #1e293b; }
        .gf-toggle:active { transform: translateY(0); }
        .gf-toggle[aria-expanded="true"] { background: #166534; border-color: #22c55e; }
        .gf-toggle[aria-expanded="true"]:hover { background: #15803d; }
        .gf-toggle svg { flex: 0 0 auto; opacity: .95; }
        .gf-toggle-label { pointer-events: none; }
        .gf-toggle-kbd {
          border: 1px solid rgba(255,255,255,.22);
          border-radius: 5px;
          padding: 2px 5px;
          font: 600 10px/1.2 ui-monospace, SFMono-Regular, Consolas, monospace;
          opacity: .7;
        }

        .gf-panel {
          position: fixed;
          right: 18px;
          bottom: 76px;
          width: min(410px, calc(100vw - 36px));
          max-height: min(74vh, 780px);
          display: flex;
          flex-direction: column;
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 18px;
          box-shadow: 0 24px 70px rgba(15, 23, 42, .28), 0 4px 14px rgba(15, 23, 42, .12);
          overflow: hidden;
          pointer-events: auto;
          animation: gf-in .18s ease-out;
        }
        .gf-panel[hidden] { display: none; }
        @keyframes gf-in {
          from { opacity: 0; transform: translateY(8px) scale(.985); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }

        .gf-head {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 14px 14px 14px 16px;
          background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
          color: #f8fafc;
        }
        .gf-head-title {
          display: flex;
          align-items: center;
          gap: 8px;
          font: 700 16px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          letter-spacing: .2px;
        }
        .gf-head-title svg { opacity: .9; }
        .gf-count {
          margin-left: 2px;
          padding: 3px 8px;
          border-radius: 999px;
          background: rgba(34, 197, 94, .18);
          border: 1px solid rgba(34, 197, 94, .35);
          color: #86efac;
          font: 600 11px/1.4 system-ui, sans-serif;
          white-space: nowrap;
        }
        .gf-head-spacer { flex: 1; }
        .gf-close {
          width: 32px;
          height: 32px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 1px solid rgba(255,255,255,.16);
          border-radius: 9px;
          background: rgba(255,255,255,.06);
          color: #e2e8f0;
          font: 400 22px/1 system-ui, sans-serif;
          cursor: pointer;
        }
        .gf-close:hover { background: rgba(255,255,255,.14); }

        .gf-body {
          overflow-y: auto;
          overscroll-behavior: contain;
          padding: 12px;
          background: #f8fafc;
        }
        .gf-body::-webkit-scrollbar { width: 10px; }
        .gf-body::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 999px; border: 3px solid #f8fafc; }

        .gf-foot {
          padding: 9px 14px;
          border-top: 1px solid #e2e8f0;
          background: #ffffff;
          color: #64748b;
          font: 500 11px/1.5 system-ui, sans-serif;
        }
        .gf-foot kbd {
          padding: 1px 5px;
          border: 1px solid #cbd5e1;
          border-bottom-width: 2px;
          border-radius: 4px;
          background: #f8fafc;
          font: 600 10px/1.3 ui-monospace, Consolas, monospace;
          color: #475569;
        }

        .gf-ex { margin: 0 0 16px; }
        .gf-ex:last-child { margin-bottom: 4px; }
        .gf-ex-title {
          margin: 2px 4px 8px;
          color: #334155;
          font: 700 13px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          text-transform: none;
        }
        .gf-q {
          margin: 0 0 8px;
          padding: 11px 12px 12px;
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-left: 3px solid #22c55e;
          border-radius: 11px;
          box-shadow: 0 1px 2px rgba(15, 23, 42, .04);
          transition: box-shadow .2s ease, background .2s ease;
        }
        .gf-q.gf-q-active {
          border-left-color: #0f172a;
          background: #fbfffc;
          box-shadow: 0 0 0 2px rgba(15, 23, 42, .09), 0 1px 2px rgba(15, 23, 42, .04);
        }
        .gf-q-top {
          display: flex;
          align-items: center;
          gap: 7px;
          margin-bottom: 7px;
        }
        .gf-q-num {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 22px;
          height: 22px;
          padding: 0 6px;
          border-radius: 7px;
          background: #0f172a;
          color: #fff;
          font: 700 12px/1 system-ui, sans-serif;
        }
        .gf-q-type {
          color: #64748b;
          font: 600 10px/1 system-ui, sans-serif;
          letter-spacing: .55px;
          text-transform: uppercase;
        }
        .gf-copy {
          margin-left: auto;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          min-height: 24px;
          padding: 3px 9px;
          border: 1px solid #cbd5e1;
          border-radius: 7px;
          background: #f8fafc;
          color: #334155;
          font: 600 10.5px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          white-space: nowrap;
          cursor: pointer;
          transition: background .15s ease, border-color .15s ease, color .15s ease;
        }
        .gf-copy:hover { background: #eef2f7; border-color: #94a3b8; }
        .gf-copy:active { transform: translateY(1px); }
        .gf-copy:focus-visible { outline: 2px solid #16a34a; outline-offset: 2px; }
        .gf-copy.gf-copied {
          background: #dcfce7;
          border-color: #86efac;
          color: #166534;
        }
        .gf-q-text {
          color: #1e293b;
          font: 400 13.5px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          overflow-wrap: anywhere;
        }
        .gf-q-text p { margin: 0 0 .45em; }
        .gf-q-text p:last-child { margin-bottom: 0; }
        .gf-q-text ul, .gf-q-text ol { margin: .35em 0; padding-left: 1.25em; }
        .gf-q-text img, .gf-answer img, .gf-template img {
          max-width: 100%;
          height: auto;
          border-radius: 6px;
          vertical-align: middle;
        }
        .gf-q-text a { color: #2563eb; }

        .gf-answer {
          margin-top: 9px;
          padding: 9px 10px 10px;
          border-radius: 9px;
          background: #f0fdf4;
          border: 1px solid #bbf7d0;
        }
        .gf-answer-label {
          display: flex;
          align-items: center;
          gap: 5px;
          margin-bottom: 5px;
          color: #166534;
          font: 700 10.5px/1 system-ui, sans-serif;
          letter-spacing: .55px;
          text-transform: uppercase;
        }
        .gf-answer-content, .gf-answer { color: #14532d; font: 400 13.5px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
        .gf-answer p { margin: 0 0 .45em; }
        .gf-answer p:last-child { margin-bottom: 0; }
        .gf-answer img { max-width: 100%; height: auto; }

        .gf-tick {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #16a34a;
          color: #fff;
          font: 700 11px/1 system-ui, sans-serif;
        }

        .gf-options { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
        .gf-options li { display: flex; align-items: flex-start; gap: 7px; }
        .gf-options li > span:last-child { min-width: 0; }
        .gf-options p { margin: 0 0 .35em; }
        .gf-options p:last-child { margin-bottom: 0; }

        .gf-blank {
          display: inline-block;
          padding: 1px 7px;
          margin: 0 2px;
          border-radius: 6px;
          background: #dcfce7;
          border: 1px solid #86efac;
          color: #14532d;
          font-weight: 700;
          white-space: nowrap;
        }
        .gf-fitb-text { color: #14532d; }
        .gf-fitb-text ul, .gf-fitb-text ol { margin: .35em 0; padding-left: 1.25em; }
        .gf-fitb-text li { margin: .2em 0; }

        .gf-blank-list { margin: 0; padding-left: 1.2em; display: grid; gap: 5px; }
        .gf-blank-nr { color: #166534; font-weight: 700; }
        .gf-or { color: #4ade80; font-weight: 600; }

        .gf-pairs { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
        .gf-pairs li { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
        .gf-pair-a, .gf-pair-b { padding: 2px 7px; border-radius: 6px; background: #dcfce7; }
        .gf-pair-a { font-weight: 700; }
        .gf-arrow { color: #16a34a; font-weight: 700; }

        .gf-order { margin: 0; padding-left: 1.35em; display: grid; gap: 5px; }
        .gf-order li::marker { color: #16a34a; font-weight: 700; }
        .gf-sentence { line-height: 1.65; }

        .gf-template { padding: 2px 0; }
        .gf-note, .gf-muted { color: #64748b; font-style: italic; }
        .gf-error {
          padding: 10px 12px;
          border: 1px solid #fecaca;
          border-radius: 10px;
          background: #fef2f2;
          color: #991b1b;
          font: 500 12.5px/1.5 system-ui, sans-serif;
        }
        .gf-loading {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 12px;
          color: #475569;
          font: 500 12.5px/1.4 system-ui, sans-serif;
        }
        .gf-spinner {
          width: 15px;
          height: 15px;
          border: 2px solid #cbd5e1;
          border-top-color: #16a34a;
          border-radius: 50%;
          animation: gf-spin .8s linear infinite;
        }
        @keyframes gf-spin { to { transform: rotate(360deg); } }

        .gf-hotspot-help { margin: 0 0 7px; color: #166534; font: 500 12px/1.45 system-ui, sans-serif; }
        .gf-hotspot-thumb {
          position: relative;
          display: block;
          width: 100%;
          overflow: hidden;
          border-radius: 8px;
          background: #e2e8f0;
          border: 1px solid #bbf7d0;
        }
        .gf-hotspot-thumb img { display: block; width: 100%; height: auto; }
        .gf-hotspot-layer { position: absolute; inset: 0; pointer-events: none; }
        .gf-hotspot-box {
          position: absolute;
          border: 3px solid #16a34a;
          background: rgba(34, 197, 94, .22);
          border-radius: 5px;
          box-shadow: inset 0 0 0 2px rgba(255,255,255,.65);
        }
        .gf-hotspot-poly { position: absolute; inset: 0; width: 100%; height: 100%; }

        .gf-empty {
          padding: 22px 16px;
          color: #475569;
          text-align: center;
          font: 500 13px/1.5 system-ui, sans-serif;
        }
        .gf-empty strong { display: block; color: #0f172a; margin-bottom: 3px; }

        @media (max-width: 560px) {
          .gf-panel {
            right: 8px;
            left: 8px;
            width: auto;
            bottom: 70px;
            max-height: 78vh;
          }
          .gf-toggle { right: 10px; bottom: 10px; height: 44px; padding: 0 14px 0 12px; }
          .gf-toggle-kbd { display: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .gf-panel, .gf-toggle, .gf-spinner { animation: none; transition: none; }
        }
      </style>

      <button id="gf-toggle" class="gf-toggle" type="button" aria-expanded="false" title="Visa facit (Alt+A)">
        ${EYE_ICON}
        <span class="gf-toggle-label">Facit</span>
        <span class="gf-toggle-kbd">Alt+A</span>
      </button>

      <aside id="gf-panel" class="gf-panel" role="dialog" aria-label="Facit" hidden>
        <header class="gf-head">
          <div class="gf-head-title">${EYE_ICON}<span>Facit</span></div>
          <span class="gf-count" id="gf-count">0 frågor</span>
          <span class="gf-head-spacer"></span>
          <button class="gf-close" id="gf-close" type="button" aria-label="Stäng facit">×</button>
        </header>
        <div class="gf-body" id="gf-body"></div>
        <footer class="gf-foot">Svaren visas direkt från övningens data. <kbd>Alt</kbd> + <kbd>A</kbd> döljer allt – tryck igen för att visa.</footer>
      </aside>
    `;

    state.host = host;
    state.root = root;
    state.panel = root.getElementById('gf-panel');
    state.toggle = root.getElementById('gf-toggle');
    state.body = root.getElementById('gf-body');
    state.count = root.getElementById('gf-count');

    state.toggle.addEventListener('click', () => {
      if (state.open) setHidden(true);
      else setOpen(true);
    });
    root.getElementById('gf-close').addEventListener('click', () => setOpen(false));
    state.body.addEventListener('click', handlePanelCopy);

    applyOpenState();
  }

  function applyOpenState() {
    if (!state.root) return;
    state.panel.hidden = !state.open;
    state.toggle.setAttribute('aria-expanded', String(state.open));
    state.toggle.title = state.open ? 'Dölj facit (Alt+A)' : 'Visa facit (Alt+A)';
    state.root.querySelector('.gf-toggle-label').textContent = state.open ? 'Dölj facit' : 'Facit';
  }

  function setOpen(open, { persist = true } = {}) {
    state.open = open;
    if (persist) storeOpen(open);
    applyOpenState();

    if (open) {
      refreshPlayers({ forceRender: true });
      applyInlineAll();
    } else {
      clearInlineAll();
    }
  }

  /*
   * Alt+A döljer allt (panel, knapp och markeringar). Nästa Alt+A
   * tar tillbaka panelen. Stängning med krysset lämnar kvar den
   * lilla Facit-knappen.
   */
  function setHidden(hidden) {
    state.hidden = hidden;

    if (hidden) {
      setOpen(false);
      if (state.host) state.host.style.display = 'none';
      return;
    }

    if (state.host) {
      state.host.style.display = state.hasPlayers ? '' : 'none';
    }
    setOpen(true);
  }

  /* ------------------------------------------------------------------ */
  /* Spelare och data                                                   */
  /* ------------------------------------------------------------------ */

  function getVisiblePlayers() {
    const seen = new Set();
    const players = [];
    for (const el of document.querySelectorAll(PLAYER_SELECTOR)) {
      if (!el.getClientRects().length) continue;
      const id = el.id.slice('exercise_'.length);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      players.push({ el, id, title: normalizeText(el.getAttribute('aria-label') || '') });
    }
    return players;
  }

  async function fetchExercise(id) {
    const response = await fetch(`/api/exercise-player/exercises/${encodeURIComponent(id)}`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) throw new Error('Inte inloggad');
    return response.json();
  }

  function ensureData(id) {
    if (state.data.has(id) || state.pending.has(id)) return;
    state.pending.add(id);
    fetchExercise(id)
      .then((data) => {
        state.data.set(id, data);
        state.errors.delete(id);
      })
      .catch((error) => {
        state.errors.set(id, error?.message || 'Kunde inte hämta');
      })
      .finally(() => {
        state.pending.delete(id);
        if (state.open) {
          renderPanel();
          scheduleInline(80);
          scheduleActiveSync(250);
        }
      });
  }

  function refreshPlayers({ forceRender = false } = {}) {
    const players = getVisiblePlayers();
    const signature = players.map((player) => player.id).join('|');
    const changed = signature !== state.playersSig;
    state.playersSig = signature;

    state.hasPlayers = players.length > 0;
    if (state.host) {
      state.host.style.display = (state.hidden || !state.hasPlayers) ? 'none' : '';
    }
    if (!players.length) {
      if (state.open) {
        state.body.innerHTML = `
          <div class="gf-empty">
            <strong>Ingen övning hittades</strong>
            Öppna en övning i läromedlet så visas facit här.
          </div>`;
        state.count.textContent = '0 frågor';
      }
      return;
    }

    if (state.open) {
      players.forEach((player) => ensureData(player.id));
      if (changed || forceRender) renderPanel();
    }
  }

  function renderPanel() {
    if (!state.root || !state.open) return;

    const players = getVisiblePlayers();
    if (!players.length) {
      state.body.innerHTML = `
        <div class="gf-empty">
          <strong>Ingen övning hittades</strong>
          Öppna en övning i läromedlet så visas facit här.
        </div>`;
      state.count.textContent = '0 frågor';
      return;
    }

    let total = 0;
    const sections = players.map((player) => {
      const error = state.errors.get(player.id);
      if (error) {
        return `
          <section class="gf-ex">
            ${player.title ? `<h3 class="gf-ex-title">${escapeHtml(player.title)}</h3>` : ''}
            <div class="gf-error">Kunde inte hämta facit (${escapeHtml(error)}). Är du inloggad?</div>
          </section>`;
      }

      const data = state.data.get(player.id);
      if (!data) {
        return `
          <section class="gf-ex">
            ${player.title ? `<h3 class="gf-ex-title">${escapeHtml(player.title)}</h3>` : ''}
            <div class="gf-loading"><span class="gf-spinner"></span> Hämtar facit…</div>
          </section>`;
      }

      const questions = (data.questions || []).filter((question) => question && question.type !== 'information' && !question.hideQuestion);
      total += questions.length;

      const cards = questions.map((question, index) => {
        const answer = extractAnswer(question);
        const questionHtml = sanitizeHtml(question.questionData?.questionText || '');
        return `
          <article class="gf-q" data-gf-player="${escapeHtml(player.id)}" data-gf-qid="${escapeHtml(question.id)}">
            <div class="gf-q-top">
              <span class="gf-q-num">${index + 1}</span>
              <span class="gf-q-type">${escapeHtml(typeLabel(question.type))}</span>
              ${isWritingQuestion(question) ? '<button class="gf-copy" type="button" data-gf-copy title="Kopiera frågan och en färdig prompt för ChatGPT"><span class="gf-copy-label">Kopiera frågan</span></button>' : ''}
            </div>
            <div class="gf-q-text">${questionHtml || '<span class="gf-muted">Bildfråga</span>'}</div>
            ${answer || '<div class="gf-note" style="margin-top:9px">Inget facit finns i elevdatan för den här frågan.</div>'}
          </article>`;
      }).join('');

      return `
        <section class="gf-ex">
          ${player.title ? `<h3 class="gf-ex-title">${escapeHtml(player.title)}</h3>` : ''}
          ${cards || '<div class="gf-note">Inga frågor i den här övningen.</div>'}
        </section>`;
    }).join('');

    state.body.innerHTML = sections;
    state.count.textContent = `${total} ${total === 1 ? 'fråga' : 'frågor'}`;
    state.activeCard = null;
    wireHotspotThumbs();
    syncActiveCard();
  }

  /* Markerar i panelen vilken fråga som är öppen i övningen. */
  function getActiveQuestionMap() {
    const active = new Map();

    for (const player of getVisiblePlayers()) {
      const panel = [...player.el.querySelectorAll('[role="tabpanel"]')]
        .find((candidate) => candidate.getClientRects().length);
      if (!panel) continue;

      const textNode = panel.querySelector('[id^="question-text-"]');
      let questionId = textNode ? textNode.id.slice('question-text-'.length) : '';

      if (!questionId) {
        const match = /-content-(.+)$/.exec(panel.id || '');
        if (match) questionId = match[1];
      }

      if (questionId) active.set(player.id, questionId);
    }

    return active;
  }

  function syncActiveCard({ scroll = true } = {}) {
    if (!state.root || !state.open) return;

    const active = getActiveQuestionMap();
    let target = null;

    for (const card of state.body.querySelectorAll('.gf-q[data-gf-player]')) {
      const isActive = active.get(card.dataset.gfPlayer) === card.dataset.gfQid;
      card.classList.toggle('gf-q-active', isActive);
      if (isActive && !target) target = card;
    }

    if (!target) {
      state.activeCard = null;
      return;
    }

    if (target === state.activeCard) return;
    state.activeCard = target;

    if (!scroll) return;

    const bodyRect = state.body.getBoundingClientRect();
    const cardRect = target.getBoundingClientRect();
    const outside = cardRect.top < bodyRect.top + 4 || cardRect.bottom > bodyRect.bottom - 4;

    if (outside) {
      state.body.scrollTo({
        top: state.body.scrollTop + (cardRect.top - bodyRect.top) - 10,
        behavior: 'smooth',
      });
    }
  }

  function scheduleActiveSync(delay = 120) {
    window.clearTimeout(state.activeTimer);
    state.activeTimer = window.setTimeout(() => {
      if (state.open) syncActiveCard();
    }, delay);
  }

  /* ------------------------------------------------------------------ */
  /* Hotspot-miniatyrer i panelen                                       */
  /* ------------------------------------------------------------------ */

  function wireHotspotThumbs() {
    if (!state.root) return;
    for (const thumb of state.root.querySelectorAll('.gf-hotspot-thumb')) {
      const img = thumb.querySelector('img');
      const layer = thumb.querySelector('.gf-hotspot-layer');
      if (!img || !layer) continue;

      let areas = [];
      try { areas = JSON.parse(thumb.dataset.gfAreas || '[]'); } catch { areas = []; }

      const draw = () => {
        layer.innerHTML = '';
        const naturalWidth = img.naturalWidth;
        const naturalHeight = img.naturalHeight;
        if (!naturalWidth || !naturalHeight) return;

        const referenceWidth = 585;
        const referenceHeight = referenceWidth / (naturalWidth / naturalHeight);

        for (const area of areas) {
          if (area?.type === 'rect' && area.rectangle) {
            const rect = area.rectangle;
            const box = document.createElement('div');
            box.className = 'gf-hotspot-box';
            box.style.left = `${(rect.x / referenceWidth) * 100}%`;
            box.style.top = `${(rect.y / referenceHeight) * 100}%`;
            box.style.width = `${(rect.width / referenceWidth) * 100}%`;
            box.style.height = `${(rect.height / referenceHeight) * 100}%`;
            layer.appendChild(box);
          } else if (area?.type === 'poly' && Array.isArray(area.polygonPoints)) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('class', 'gf-hotspot-poly');
            svg.setAttribute('viewBox', `0 0 ${referenceWidth} ${referenceHeight}`);
            svg.setAttribute('preserveAspectRatio', 'none');
            const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
            polygon.setAttribute('points', area.polygonPoints.map((point) => `${point.x},${point.y}`).join(' '));
            polygon.setAttribute('fill', 'rgba(34,197,94,.22)');
            polygon.setAttribute('stroke', '#16a34a');
            polygon.setAttribute('stroke-width', '4');
            polygon.setAttribute('vector-effect', 'non-scaling-stroke');
            svg.appendChild(polygon);
            layer.appendChild(svg);
          }
        }
      };

      if (img.complete && img.naturalWidth) draw();
      else img.addEventListener('load', draw, { once: true });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Markeringar direkt i frågorna                                      */
  /* ------------------------------------------------------------------ */

  function ensureInlineStyles() {
    if (document.getElementById('gleerups-facit-inline-style')) return;
    const style = document.createElement('style');
    style.id = 'gleerups-facit-inline-style';
    style.textContent = `
      .gf-correct {
        box-shadow: inset 3px 0 0 #16a34a;
        border-radius: 8px;
        background: rgba(34, 197, 94, .055) !important;
      }
      .gf-badge {
        display: inline-flex !important;
        align-items: center;
        gap: 4px;
        margin: 5px 0 0 6px;
        padding: 2px 8px;
        border: 1px solid #86efac;
        border-radius: 999px;
        background: #dcfce7;
        color: #166534;
        font: 700 11px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        white-space: nowrap;
        vertical-align: middle;
        pointer-events: none;
      }
      .gf-badge-graphical {
        position: absolute;
        top: 6px;
        right: 6px;
        margin: 0;
        z-index: 3;
        box-shadow: 0 2px 6px rgba(15, 23, 42, .18);
      }
      .gf-fitb-input {
        outline: 2px solid rgba(22, 163, 74, .75) !important;
        outline-offset: 1px;
        border-radius: 4px;
        background: #f0fdf4 !important;
      }
      .gf-fitb-input::placeholder {
        color: #15803d !important;
        opacity: 1 !important;
        font-weight: 700;
      }
      .gf-hint {
        display: inline-flex;
        align-items: center;
        margin: 0 4px;
        padding: 1px 7px;
        border: 1px solid #86efac;
        border-radius: 999px;
        background: #dcfce7;
        color: #166534;
        font: 700 11px/1.6 system-ui, sans-serif;
        white-space: nowrap;
        vertical-align: middle;
        pointer-events: none;
      }
      .gf-hotspot-layer-page {
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 4;
      }
      .gf-hotspot-box-page {
        position: absolute;
        border: 3px solid #16a34a;
        background: rgba(34, 197, 94, .2);
        border-radius: 5px;
        box-shadow: inset 0 0 0 2px rgba(255,255,255,.7);
        pointer-events: none;
      }
    `;
    document.head.appendChild(style);
  }

  function clearInline(root = document) {
    root.querySelectorAll('.gf-badge, .gf-hint, .gf-hotspot-layer-page').forEach((el) => el.remove());
    root.querySelectorAll('.gf-correct').forEach((el) => el.classList.remove('gf-correct'));
    root.querySelectorAll('.gf-fitb-input').forEach((el) => {
      el.classList.remove('gf-fitb-input');
      if (el.dataset.gfFacitTitle !== undefined) {
        el.title = el.dataset.gfFacitTitle;
        delete el.dataset.gfFacitTitle;
      }
      if (el.dataset.gfFacitPlaceholder !== undefined) {
        el.placeholder = el.dataset.gfFacitPlaceholder;
        delete el.dataset.gfFacitPlaceholder;
      }
    });
    root.querySelectorAll('[data-gf-facit-pos]').forEach((el) => {
      el.style.position = el.dataset.gfFacitPos || '';
      delete el.dataset.gfFacitPos;
    });
  }

  function clearInlineAll() {
    clearInline(document);
  }

  function setRelative(el) {
    if (!el) return;
    if (!el.dataset.gfFacitPos) el.dataset.gfFacitPos = el.style.position || '';
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  }

  function addBadge(host, text = 'Rätt svar', graphical = false) {
    if (!host) return;
    if (host.querySelector(':scope > .gf-badge')) return;
    const badge = document.createElement('span');
    badge.className = 'gf-badge' + (graphical ? ' gf-badge-graphical' : '');
    badge.textContent = '✓ ' + text;
    host.appendChild(badge);
  }

  function addHintAfter(el, text) {
    if (!el || !el.parentElement) return;
    const hint = document.createElement('span');
    hint.className = 'gf-hint';
    hint.textContent = text;
    el.insertAdjacentElement('afterend', hint);
  }

  function annotateChoices(question, container) {
    const items = collectChoiceItems(question.questionData);
    if (!items.length) return;

    const graphical = question.type.startsWith('graphical');

    if (!graphical) {
      for (const item of items) {
        if (!item?.isCorrect) continue;
        const textEl = container.querySelector(`#choice-text-${CSS.escape(item.id)}`);
        if (!textEl) continue;
        const row = textEl.parentElement;
        if (row) row.classList.add('gf-correct');
        addBadge(textEl, 'Rätt svar', false);
      }
      return;
    }

    /* Bildfrågor: matcha mot bildens src, annars mot ordningen. */
    const buttons = [...container.querySelectorAll('button[role="radio"], button[role="checkbox"]')];
    if (!buttons.length) return;

    items.forEach((item, index) => {
      if (!item?.isCorrect) return;

      let button = null;
      const itemImg = new DOMParser().parseFromString(item.text || '', 'text/html').querySelector('img');
      const itemSrc = itemImg?.getAttribute('src');
      if (itemSrc) {
        button = buttons.find((candidate) => {
          const img = candidate.querySelector('img');
          return img && (img.getAttribute('src') === itemSrc || img.src.endsWith(itemSrc));
        }) || null;
      }
      if (!button) button = buttons[index] || null;
      if (!button) return;

      button.classList.add('gf-correct');
      setRelative(button);
      addBadge(button, 'Rätt svar', true);
    });
  }

  function annotateFitb(question, container) {
    const blanks = collectBlanks(question.questionData);
    if (!blanks.length) return;

    const fields = [...container.querySelectorAll('input, select, textarea')]
      .filter((field) => !field.disabled && field.type !== 'hidden');

    fields.forEach((field, index) => {
      const blank = blanks[index];
      if (!blank?.answers?.length) return;
      const answer = blank.answers.join(' / ');

      field.classList.add('gf-fitb-input');
      if (field.dataset.gfFacitTitle === undefined) field.dataset.gfFacitTitle = field.title || '';
      field.title = `Rätt svar: ${answer}`;

      if (field.tagName === 'INPUT' && (field.type === 'text' || field.type === 'search' || !field.type)) {
        if (field.dataset.gfFacitPlaceholder === undefined) field.dataset.gfFacitPlaceholder = field.placeholder || '';
        field.placeholder = answer;
      } else if (field.tagName === 'SELECT') {
        addHintAfter(field, answer);
      }
    });
  }

  function annotateHotspot(question, container) {
    const hotspot = question.questionData?.hotspotData;
    const mediaUrl = hotspot?.media?.url;
    const areas = hotspot?.hotspotAnswers || [];
    if (!mediaUrl || !areas.length) return;

    const img = [...container.querySelectorAll('img')].find((candidate) => {
      const src = candidate.getAttribute('src') || '';
      return src === mediaUrl || candidate.src.endsWith(mediaUrl);
    });
    if (!img || !img.parentElement) return;

    const wrapper = img.parentElement;
    setRelative(wrapper);

    const layer = document.createElement('div');
    layer.className = 'gf-hotspot-layer-page';
    wrapper.appendChild(layer);

    const draw = () => {
      layer.innerHTML = '';
      const naturalWidth = img.naturalWidth;
      const naturalHeight = img.naturalHeight;
      if (!naturalWidth || !naturalHeight) return;

      const referenceWidth = 585;
      const referenceHeight = referenceWidth / (naturalWidth / naturalHeight);
      const width = img.clientWidth || img.offsetWidth;
      const height = img.clientHeight || img.offsetHeight;
      const offsetX = img.offsetLeft;
      const offsetY = img.offsetTop;

      for (const area of areas) {
        if (area?.type === 'rect' && area.rectangle) {
          const rect = area.rectangle;
          const box = document.createElement('div');
          box.className = 'gf-hotspot-box-page';
          box.style.left = `${offsetX + (rect.x / referenceWidth) * width}px`;
          box.style.top = `${offsetY + (rect.y / referenceHeight) * height}px`;
          box.style.width = `${(rect.width / referenceWidth) * width}px`;
          box.style.height = `${(rect.height / referenceHeight) * height}px`;
          layer.appendChild(box);
        } else if (area?.type === 'poly' && Array.isArray(area.polygonPoints)) {
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          svg.setAttribute('viewBox', `0 0 ${referenceWidth} ${referenceHeight}`);
          svg.setAttribute('preserveAspectRatio', 'none');
          svg.style.cssText = `position:absolute;left:${offsetX}px;top:${offsetY}px;width:${width}px;height:${height}px;pointer-events:none;`;
          const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
          polygon.setAttribute('points', area.polygonPoints.map((point) => `${point.x},${point.y}`).join(' '));
          polygon.setAttribute('fill', 'rgba(34,197,94,.2)');
          polygon.setAttribute('stroke', '#16a34a');
          polygon.setAttribute('stroke-width', '3');
          polygon.setAttribute('vector-effect', 'non-scaling-stroke');
          svg.appendChild(polygon);
          layer.appendChild(svg);
        }
      }
    };

    if (img.complete && img.naturalWidth) draw();
    else img.addEventListener('load', draw, { once: true });
  }

  function annotateAll() {
    if (!state.open) return;

    ensureInlineStyles();
    state.applying = true;

    try {
      for (const player of getVisiblePlayers()) {
        const data = state.data.get(player.id);
        if (!data) continue;

        const questions = new Map((data.questions || []).map((question) => [question.id, question]));
        const textNodes = [...player.el.querySelectorAll('[id^="question-text-"]')]
          .filter((el) => el.getClientRects().length);

        for (const textNode of textNodes) {
          const questionId = textNode.id.slice('question-text-'.length);
          const question = questions.get(questionId);
          if (!question) continue;

          const container = textNode.closest('[data-sentry-element="QuestionWrapper"]')
            || textNode.closest('[role="tabpanel"]')
            || player.el;

          if (isChoiceType(question.type)) annotateChoices(question, container);
          else if (question.type === 'fitb-text' || question.type === 'fitb-table') annotateFitb(question, container);
          else if (question.type === 'hotspot') annotateHotspot(question, container);
        }
      }
    } finally {
      state.applying = false;
      if (state.observer) state.observer.takeRecords();
    }
  }

  function applyInlineAll() {
    if (!state.open) return;
    ensureInlineStyles();
    clearInlineAll();
    annotateAll();
    syncActiveCard();
  }

  function scheduleInline(delay = 250) {
    window.clearTimeout(state.inlineTimer);
    state.inlineTimer = window.setTimeout(() => {
      if (state.open) applyInlineAll();
    }, delay);
  }

  function scheduleRefresh(delay = 300) {
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(() => {
      refreshPlayers();
    }, delay);
  }

  /* ------------------------------------------------------------------ */
  /* Observer + start                                                   */
  /* ------------------------------------------------------------------ */

  function observePage() {
    state.observer = new MutationObserver(() => {
      if (state.applying) return;
      scheduleRefresh(300);
      if (state.open) {
        scheduleInline(300);
        scheduleActiveSync(150);
      }
    });

    state.observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'data-state'],
    });
  }

  window.addEventListener('resize', () => {
    if (!state.open) return;
    window.clearTimeout(state.hotspotRedrawTimer);
    state.hotspotRedrawTimer = window.setTimeout(() => scheduleInline(50), 200);
  });

  window.addEventListener('popstate', () => scheduleRefresh(200));

  document.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) return;
    if (String(event.key).toLowerCase() !== 'a') return;

    event.preventDefault();

    if (state.hidden) {
      setHidden(false);
    } else if (state.open) {
      setHidden(true);
    } else {
      setOpen(true);
    }
  }, true);

  function start() {
    ensureUI();
    observePage();
    refreshPlayers({ forceRender: true });

    /* React-appen kan rendera klart efter att skriptet startat. */
    window.setTimeout(() => refreshPlayers({ forceRender: state.open }), 800);
    window.setTimeout(() => refreshPlayers({ forceRender: state.open }), 2500);
    window.setTimeout(() => refreshPlayers({ forceRender: state.open }), 6000);

    if (state.open) {
      /* Öppna panelen först när en övning faktiskt finns på sidan. */
      window.setTimeout(() => {
        if (state.open) {
          refreshPlayers({ forceRender: true });
          applyInlineAll();
        }
      }, 1200);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();

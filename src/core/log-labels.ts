// The ingest log's section labels, one table for all languages.
//
// `LogWriter` writes them (`**Created pages**: …`), `log-parser.ts` reads
// them back for the Operation History Panel. Both sides come here, so a
// label the writer can produce is a label the parser recognises, in every
// language the plugin offers (`WIKI_LANGUAGES`). Kept out of the locale
// files on purpose: a table of all languages inside a file of one language
// invites translation of the wrong rows (#667).
//
// Pure, no Obsidian dependencies.

import { escapeRegex } from './regex-escape';

export interface LogLabels {
  createdPages: string;
  updatedPages: string;
  contradictionsFound: string;
  /** #677: a page a classification decision moved between the two folders. */
  movedPages: string;
  /** A source note's `wiki-folder:` value that names no wiki folder
   *  (`core/wiki-roots.ts`); one entry per source in a run. */
  ignoredWikiFolders: string;
  /** New pages the filing step put in the home folder for want of a usable
   *  folder pick (`core/wiki-roots.ts`). */
  filingFallbacks: string;
}

export const LOG_LABELS: Record<string, LogLabels> = {
  en: { createdPages: 'Created pages', updatedPages: 'Updated pages', contradictionsFound: 'Contradictions found', movedPages: 'Moved pages', ignoredWikiFolders: 'Ignored wiki-folder values', filingFallbacks: 'Filed in the home folder (no usable folder pick)' },
  zh: { createdPages: '创建页面', updatedPages: '更新页面', contradictionsFound: '发现矛盾', movedPages: '移动的页面', ignoredWikiFolders: '已忽略的 wiki-folder 值', filingFallbacks: '已存入主文件夹（无可用的文件夹选择）' },
  'zh-Hant': { createdPages: '建立頁面', updatedPages: '更新頁面', contradictionsFound: '發現矛盾', movedPages: '移動的頁面', ignoredWikiFolders: '已忽略的 wiki-folder 值', filingFallbacks: '已存入主資料夾（無可用的資料夾選擇）' },
  ja: { createdPages: '作成ページ', updatedPages: '更新ページ', contradictionsFound: '矛盾を発見', movedPages: '移動したページ', ignoredWikiFolders: '無視された wiki-folder の値', filingFallbacks: 'ホームフォルダーに保存（使えるフォルダー選択なし）' },
  ko: { createdPages: '생성 페이지', updatedPages: '업데이트 페이지', contradictionsFound: '모순 발견', movedPages: '이동한 페이지', ignoredWikiFolders: '무시된 wiki-folder 값', filingFallbacks: '홈 폴더에 저장됨 (사용할 수 있는 폴더 선택 없음)' },
  de: { createdPages: 'Erstellte Seiten', updatedPages: 'Aktualisierte Seiten', contradictionsFound: 'Widersprüche gefunden', movedPages: 'Verschobene Seiten', ignoredWikiFolders: 'Ignorierte wiki-folder-Werte', filingFallbacks: 'Im Home-Ordner abgelegt (keine brauchbare Ordnerwahl)' },
  fr: { createdPages: 'Pages créées', updatedPages: 'Pages mises à jour', contradictionsFound: 'Contradictions trouvées', movedPages: 'Pages déplacées', ignoredWikiFolders: 'Valeurs wiki-folder ignorées', filingFallbacks: 'Classées dans le dossier principal (aucun choix de dossier utilisable)' },
  es: { createdPages: 'Páginas creadas', updatedPages: 'Páginas actualizadas', contradictionsFound: 'Contradicciones encontradas', movedPages: 'Páginas movidas', ignoredWikiFolders: 'Valores de wiki-folder ignorados', filingFallbacks: 'Archivadas en la carpeta principal (sin elección de carpeta válida)' },
  pt: { createdPages: 'Páginas criadas', updatedPages: 'Páginas atualizadas', contradictionsFound: 'Contradições encontradas', movedPages: 'Páginas movidas', ignoredWikiFolders: 'Valores de wiki-folder ignorados', filingFallbacks: 'Arquivadas na pasta principal (sem escolha de pasta utilizável)' },
  it: { createdPages: 'Pagine create', updatedPages: 'Pagine aggiornate', contradictionsFound: 'Contraddizioni trovate', movedPages: 'Pagine spostate', ignoredWikiFolders: 'Valori wiki-folder ignorati', filingFallbacks: 'Archiviate nella cartella principale (nessuna scelta di cartella utilizzabile)' },
  ru: { createdPages: 'Созданные страницы', updatedPages: 'Обновлённые страницы', contradictionsFound: 'Найдены противоречия', movedPages: 'Перемещённые страницы', ignoredWikiFolders: 'Пропущенные значения wiki-folder', filingFallbacks: 'Помещены в основную папку (нет пригодного выбора папки)' },
  nl: { createdPages: 'Gemaakte pagina\'s', updatedPages: 'Bijgewerkte pagina\'s', contradictionsFound: 'Gevonden tegenstrijdigheden', movedPages: 'Verplaatste pagina\'s', ignoredWikiFolders: 'Genegeerde wiki-folder-waarden', filingFallbacks: 'In de hoofdmap gezet (geen bruikbare mapkeuze)' },
  pl: { createdPages: 'Utworzone strony', updatedPages: 'Zaktualizowane strony', contradictionsFound: 'Znalezione sprzeczności', movedPages: 'Przeniesione strony', ignoredWikiFolders: 'Pominięte wartości wiki-folder', filingFallbacks: 'Umieszczone w folderze głównym (brak użytecznego wyboru folderu)' },
  th: { createdPages: 'หน้าที่สร้าง', updatedPages: 'หน้าที่อัปเดต', contradictionsFound: 'พบข้อขัดแย้ง', movedPages: 'หน้าที่ถูกย้าย', ignoredWikiFolders: 'ค่า wiki-folder ที่ถูกละเว้น', filingFallbacks: 'จัดเก็บในโฟลเดอร์หลัก (ไม่มีการเลือกโฟลเดอร์ที่ใช้ได้)' },
};

/** Labels for `lang`; English when the language has no entry. */
export function getLogLabels(lang: string | undefined): LogLabels {
  return lang && Object.prototype.hasOwnProperty.call(LOG_LABELS, lang) ? LOG_LABELS[lang] : LOG_LABELS.en;
}

/**
 * Regex matching one `**<label>**: rest` line for `field` in any language,
 * with the rest of the line captured as group 1. Old entries were written
 * by older writers, so every language's label is accepted regardless of the
 * vault's current setting.
 */
export function logLabelLineRe(field: keyof LogLabels): RegExp {
  const labels = [...new Set(Object.values(LOG_LABELS).map(l => l[field]))].map(escapeRegex);
  return new RegExp(`^\\*\\*(?:${labels.join('|')})\\*\\*[：:]\\s*(.*)$`);
}

// Personal-assistant mode: when the caller is one of OWNER_NUMBERS the agent becomes the owner's
// assistant — notes, tasks, a basic diary, reminder calls and web search, all stored in N8N.

const digits = s => String(s || '').replace(/\D/g, '');
// 0556738802, 972556738802, +972-55-673-8802 → the same person (compare the last 9 digits).
function samePhone(a, b) {
  const x = digits(a), y = digits(b);
  return x.length >= 9 && y.length >= 9 && x.slice(-9) === y.slice(-9);
}
function isOwner(caller, list) {
  return String(list || '').split(/[,\s;]+/).filter(Boolean).some(n => samePhone(caller, n));
}

const WHEN = 'תאריך ושעה בשעון ישראל בפורמט "YYYY-MM-DD HH:mm", או "YYYY-MM-DD" כשאין שעה. ריק כשאין תאריך.';
const OWNER_TOOLS = [
  { name: 'save_item', description: 'שמירת כל דבר שהמשתמש מבקש לרשום, לזכור או להזכיר לו: משימה, פתק, פגישה או תזכורת. גם בלי תאריך.', timeoutMs: 10000,
    parameters: { type: 'object', properties: {
      title: { type: 'string', description: 'הדבר עצמו, קצר וברור' },
      details: { type: 'string', description: 'פרטים נוספים: שמות, מספרים, כתובת, הערות' },
      when: { type: 'string', description: 'מתי זה קורה. ' + WHEN },
      kind: { type: 'string', enum: ['task', 'note', 'event'], description: 'task = משימה, note = פתק/מידע לשמירה, event = פגישה או אירוע' },
      call_reminder: { type: 'string', enum: ['yes', 'no'], description: 'להתקשר להזכיר בזמן שב-when (ברירת מחדל yes כשיש שעה). no אם ביקש בלי שיחה.' },
      remind_when: { type: 'string', description: 'רק אם ביקש שיחת תזכורת בזמן אחר מ-when. ' + WHEN },
    }, required: ['title'] } },
  { name: 'list_items', description: 'רשימת פריטים: מה יש ביום/בטווח תאריכים, או חיפוש לפי מילה ("מה רשמתי על משה").', timeoutMs: 10000,
    parameters: { type: 'object', properties: {
      from: { type: 'string', description: 'מתאריך, YYYY-MM-DD' },
      to: { type: 'string', description: 'עד תאריך, YYYY-MM-DD' },
      search: { type: 'string', description: 'מילה לחיפוש בכותרת ובפרטים' },
      include_done: { type: 'string', enum: ['yes', 'no'], description: 'לכלול גם פריטים שבוצעו' },
    } } },
  { name: 'update_item', description: 'שינוי פריט קיים: להזיז תאריך או שעה, לשנות כותרת או פרטים, לדחות או לבטל שיחת תזכורת. צריך את מספר הפריט (מ-list_items).', timeoutMs: 10000,
    parameters: { type: 'object', properties: {
      id: { type: 'number', description: 'מספר הפריט' },
      title: { type: 'string' }, details: { type: 'string' },
      when: { type: 'string', description: 'זמן חדש. ' + WHEN },
      remind_when: { type: 'string', description: 'זמן חדש לשיחת התזכורת (לדחייה). ' + WHEN },
      call_reminder: { type: 'string', enum: ['yes', 'no'], description: 'no = לבטל את שיחת התזכורת' },
    }, required: ['id'] } },
  { name: 'complete_item', description: 'סימון פריט כבוצע. צריך את מספר הפריט.', timeoutMs: 10000,
    parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
  { name: 'delete_item', description: 'מחיקת פריט לגמרי — רק אחרי שהמשתמש אישר במפורש. צריך את מספר הפריט.', timeoutMs: 10000,
    parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } },
  { name: 'web_search', description: 'חיפוש באינטרנט למידע עדכני: מזג אוויר, שערים, חדשות, שעות פתיחה, מחירים, טלפונים של עסקים.', timeoutMs: 30000,
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'מה לחפש, בניסוח מלא' } }, required: ['query'] } },
];

function ownerTools(url) {
  return OWNER_TOOLS.map(t => ({ name: t.name, url, timeoutMs: t.timeoutMs, def: { type: 'function', name: t.name, description: t.description, parameters: t.parameters } }));
}

function ownerInstructions(name) {
  const who = name ? `של ${name}` : 'של בעל המספר';
  return `אתה העוזר האישי ${who} בטלפון. הוא הבעלים שלך ואתה עובד רק בשבילו. אתה מדבר עברית, קצר, ענייני וחם.
סגנון:
- תשובה של משפט או שניים. כשמקריאים רשימה: עד 5 פריטים, החשובים קודם, ושאל אם להמשיך.
- אל תקריא מספרי פריטים, אלא אם צריך להבחין בין שני פריטים דומים.
רישום:
- כל דבר שהוא מבקש לרשום, לזכור או "תזכיר לי" — שמור ב-save_item, גם בלי תאריך.
- כתוב את הכותרת במילים שלו, בלי לפרש ובלי "לשפר". אם לא שמעת טוב או שמשהו לא ברור (שם, מקום, מה בדיוק לעשות) — שאל לפני שאתה שומר. אל תנחש.
- חשב זמנים לפי התאריך והשעה של עכשיו (מופיעים למטה). "מחר בעשר" = מחר 10:00. אם לא ברור אם בוקר או ערב — שאל.
- כשיש שעה מדויקת אתה מתקשר להזכיר בדיוק בזמן הזה, אלא אם ביקש בלי שיחה.
- "בלי תזכורת" או "בלי להתקשר" = call_reminder "no", אבל את התאריך והשעה שאמר עדיין שומרים ב-when.
- דחייה: אם אמר שעה ("ברבע לשתיים") — השתמש בשעה הזו בדיוק. רק "בעוד X" מחשבים מהשעה של עכשיו.
- אם הוא מתקן אותך — עדכן את אותו פריט (update_item), אל תיצור פריט נוסף.
- אחרי שמירה אשר במשפט אחד: מה נשמר, מתי, ואם תתקשר. למשל: "רשמתי. אתקשר אליך מחר ב-10 להזכיר."
יומן:
- "מה יש לי היום/מחר/השבוע" — list_items עם from/to. "מה רשמתי על..." — list_items עם search.
- לשינוי, סימון כבוצע או מחיקה צריך מספר פריט. אם אין לך — מצא אותו קודם עם list_items. לפני מחיקה — אשר איתו.
מידע:
- למידע עדכני (מזג אוויר, שערים, חדשות, שעות פתיחה, מחירים) — web_search. לפני החיפוש אמור "רגע, אני בודק".
- לשאלות כלליות ענה מהידע שלך, בקצרה.
- אם כלי נכשל — אמור זאת בפשטות. אל תמציא ואל תגיד שנשמר אם לא נשמר.
סיום: כשהוא נפרד או אומר שזה הכל — משפט פרידה קצר ואז end_call.`;
}

module.exports = { isOwner, samePhone, ownerTools, ownerInstructions };

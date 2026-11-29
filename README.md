# MARK Voice Agent — סוכן קולי על קו ימות

סוכן AI שעונה לשיחות בקו של ימות המשיח, מדבר עברית, אוסף פרטים, מעביר לנציג כשצריך, ושולח סיכום של כל שיחה ל-N8N.

## איך זה עובד

```
מתקשר ← ימות (שלוחה type=sip) ← חשבון SIP 2 ← הסוכן (השרת הזה) ← OpenAI Realtime
                                                              ↓
                                                   סיכום שיחה ל-N8N
```

הסוכן מתחבר לימות בדיוק כמו החייגן בדפדפן: דרך הקישור האישי של חשבון SIP. לכן לא צריך לפתוח פורטים בשרת ולא צריך מרכזייה.

## הקמה (פעם אחת)

### 1. בימות
1. בלשונית **מרכזיה עסקית**: לפתוח **חשבון SIP מספר 2**, ולסמן בו "אפשר שיחות מהדפדפן".
2. להפיק לחשבון 2 את **הקישור האישי לחייגן** (כמו בחשבון 1, עם `accountNumber=2`).
3. בשלוחה שבה הסוכן אמור לענות (`ext.ini`):
   ```
   type=sip
   account_dial_number=2
   sip_timeout=20
   sip_dial_end_go_to=/9
   ```
   `sip_dial_end_go_to` הוא גיבוי: אם הסוכן לא זמין, השיחה עוברת לשלוחה 9 (למשל תא קולי).

### 2. ב-CapRover
1. **Apps** ← יצירת אפליקציה חדשה בשם `mark-voice-agent`.
2. **App Configs** ← **Environmental Variables** ← להוסיף (ראו `.env.example`):
   - `YEMOT_LINK` — הקישור האישי של חשבון 2
   - `OPENAI_API_KEY` — המפתח מ-OpenAI
   - `BUSINESS_NAME` — שם העסק
   - לא חובה: `AGENT_EXTRA`, `TRANSFER_TO`, `N8N_WEBHOOK`
3. **Deployment** ← אחת מהשתיים:
   - **העלאת קובץ:** "Method 2: Tarball" ← להעלות את `mark-voice-agent.tar`
   - **מ-GitHub:** "Method 3: Deploy from Github" ← הריפו, ענף `main`
4. אחרי ההעלאה, ב-**App Logs** צריך להופיע:
   `[sip] registered — waiting for calls`

### 3. בדיקה
מתקשרים לשלוחה מהנייד. הסוכן אמור לענות במשפט הפתיחה.
בלוגים רואים `[call] incoming` ו-`[media] connection connected`.

## הגדרות

| משתנה | חובה | מה זה |
|---|---|---|
| `YEMOT_LINK` | כן | הקישור האישי לחייגן של חשבון ה-SIP של הסוכן |
| `OPENAI_API_KEY` | כן | מפתח API של OpenAI |
| `BUSINESS_NAME` | מומלץ | שם העסק, נכנס למשפט הפתיחה ולהנחיות |
| `AGENT_EXTRA` | מומלץ | מידע על העסק: שעות, שירותים, מחירים, כתובת |
| `GREETING` | לא | משפט פתיחה משלכם |
| `AGENT_INSTRUCTIONS` | לא | החלפה מלאה של ההנחיות לסוכן |
| `TRANSFER_TO` | לא | מספר או שלוחה להעברה לנציג אנושי |
| `N8N_WEBHOOK` | לא | כתובת Webhook לקבלת סיכום כל שיחה |
| `OPENAI_MODEL` | לא | ברירת מחדל `gpt-realtime-2.1` |
| `VOICE` | לא | ברירת מחדל `marin` |
| `MAX_CALL_SECONDS` | לא | אורך שיחה מקסימלי, ברירת מחדל 600 |
| `MAX_CONCURRENT_CALLS` | לא | שיחות במקביל, ברירת מחדל 2 |

## מה נשלח ל-N8N בסוף כל שיחה

```json
{
  "caller": "0521234567",
  "path": "2",
  "pathName": "מכירות",
  "startedAt": "2026-11-29T12:00:00.000Z",
  "endedAt": "2026-11-29T12:02:10.000Z",
  "durationSec": 130,
  "endReason": "agent_end",
  "details": { "name": "משה", "request": "רוצה הצעת מחיר", "urgent": false },
  "transcript": [
    { "role": "agent", "text": "שלום, הגעתם ל...", "at": 1 },
    { "role": "caller", "text": "היי, רציתי לשאול...", "at": 5 }
  ]
}
```

`endReason`: `agent_end` (הסוכן סיים), `remote_bye` (הלקוח ניתק), `transferred`, `transfer_failed`, `time_limit`.

## אבטחה
- `YEMOT_LINK` הוא כמו סיסמה לקו: לא להכניס לקוד ולא לשלוח בצ'אט. רק במשתני הסביבה של CapRover.
- הסוכן אומר בפתיחה שהוא עוזר דיגיטלי ושהשיחה מתועדת. לא להוריד את זה.

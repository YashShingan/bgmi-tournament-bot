# Google Forms Optional Integration Setup

This integration is optional. If you do not use Google Forms, you may omit `PUBLIC_URL` and `FORMS_WEBHOOK_SECRET`, while keeping the HTTP `/health` endpoint running.

## Important Security & Workflow Note

Google Forms submissions **do not prove Discord identity**. Imported submissions are staged into the `pending_registrations` table for staff review via the **Import Queue** button. Players must still verify their BGMI UID/IGN in Discord and finalize their team roster in Discord.

## Setup Steps

1. Open your Google Form, click the three-dots menu -> **Script editor** (Apps Script).
2. Replace the code in `Code.gs` with the contents of `apps-script.gs`.
3. In Apps Script **Project Settings -> Script Properties**, add:
   - `WEBHOOK_URL`: `${PUBLIC_URL}/webhooks/forms` (for example, `https://your-bot-domain.example/webhooks/forms`)
   - `SHARED_SECRET`: must exactly match `FORMS_WEBHOOK_SECRET` in your `.env` file.
4. In Apps Script **Triggers -> Add Trigger**, configure an installable trigger:
   - Function to run: `onFormSubmit`
   - Event source: `From form`
   - Event type: `On form submit`
5. Authorize the script when prompted.

## Suggested Exact Form Field Titles

- `Registration token`
- `Team name`
- `Team tag`
- `Captain Discord user ID`
- `Captain BGMI UID`
- `Captain exact IGN`
- `Player 2 Discord ID`
- `Player 2 BGMI UID`
- `Player 2 IGN`
- `Player 3 Discord ID`
- `Player 3 BGMI UID`
- `Player 3 IGN`
- `Player 4 Discord ID`
- `Player 4 BGMI UID`
- `Player 4 IGN`
- `Substitute Discord ID`
- `Substitute BGMI UID`
- `Substitute IGN`
- `Rules acceptance`

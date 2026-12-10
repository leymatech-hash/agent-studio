# AgentStudio B2B — Multi-Sector AI SaaS Platform

Glassmorphism B2B AI Agent Studio with Visual Screenshot/Video Workflow Training (`gemini-3.8-flash`), live Playwright execution, PostgreSQL persistence, and Admin session login.

## Deploy on Render (Docker)

1. Upload this folder's contents to a new GitHub repository.
2. On **Render**, create a **PostgreSQL** database and copy its **Internal Database URL**.
3. Create a **New Web Service** on Render:
   - **Runtime:** `Docker`
   - **Environment Variables:**
     - `GEMINI_API_KEY` = your Gemini API key
     - `DATABASE_URL` = your Render PostgreSQL Internal Database URL
     - `ADMIN_PASSWORD` = your chosen dashboard login password
4. Deploy — `/api/health` will report `"database": "postgresql"`, `"authRequired": true`, and `"geminiConfigured": true`.

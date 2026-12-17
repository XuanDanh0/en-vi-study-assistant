@echo off
cd /d "%~dp0backend"
if not exist ".venv\Scripts\python.exe" py -3 -m venv .venv
if not exist ".env" (
  copy .env.example .env >nul
  echo Da tao backend\.env. Hay dan OpenAI API key vao file nay, luu lai va chay lai script.
  notepad .env
  pause
)
call .venv\Scripts\activate.bat
python -m pip install -r requirements.txt
python -m uvicorn main:app --host 127.0.0.1 --port 8000 --reload
pause

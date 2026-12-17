import os
from typing import Any

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "").strip()
TRANSLATION_MODEL = "gpt-realtime-translate"
SOURCE_TRANSCRIPTION_MODEL = "gpt-live-transcribe"
REALTIME_TRANSCRIPTION_SECRETS_URL = "https://api.openai.com/v1/realtime/client_secrets"
OPENAI_CLIENT_SECRETS_URL = "https://api.openai.com/v1/realtime/translations/client_secrets"

app = FastAPI(
    title="EN–VI Live Translator API",
    version="2.3.1",
    description="Creates short-lived OpenAI Realtime Translation secrets for browser computer-audio and microphone capture.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "openai_configured": bool(OPENAI_API_KEY),
        "translation_model": TRANSLATION_MODEL,
        "source_transcription_model": SOURCE_TRANSCRIPTION_MODEL,
        "dedicated_transcription": True,
    }


@app.post("/api/session")
async def create_translation_session(request: Request) -> dict[str, Any]:
    """Create a short-lived browser credential. Never return the standard API key."""
    try:
        request_data = await request.json()
    except Exception:
        request_data = {}
    capture_mode = request_data.get("capture_mode", "computer") if isinstance(request_data, dict) else "computer"
    if capture_mode not in {"computer", "microphone", "both"}:
        raise HTTPException(status_code=400, detail="capture_mode phải là computer, microphone hoặc both.")

    # Laptop microphones capture a room rather than a close-talk headset.
    # Far-field noise reduction can help preserve speech in classroom conditions.
    noise_reduction = {"type": "far_field"} if capture_mode in {"microphone", "both"} else None
    if not OPENAI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="Chưa cấu hình OPENAI_API_KEY trong backend/.env.",
        )

    payload = {
        "expires_after": {"anchor": "created_at", "seconds": 600},
        "session": {
            "model": TRANSLATION_MODEL,
            "audio": {
                "input": {
                    # English source captions are handled by a separate
                    # gpt-live-transcribe session. This translation session
                    # focuses only on producing the Vietnamese translation.
                    "noise_reduction": noise_reduction,
                },
                "output": {"language": "vi"},
            },
        },
    }

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=8.0)) as client:
            response = await client.post(
                OPENAI_CLIENT_SECRETS_URL,
                headers={
                    "Authorization": f"Bearer {OPENAI_API_KEY}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail="OpenAI tạo phiên quá thời gian chờ.") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Không kết nối được tới OpenAI API.") from exc

    try:
        data = response.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="OpenAI trả về dữ liệu không hợp lệ.") from exc

    if response.status_code >= 400:
        error_data = data.get("error", {}) if isinstance(data, dict) else {}
        message = error_data.get("message") or "OpenAI không thể tạo phiên dịch."
        raise HTTPException(status_code=502, detail=message)

    # OpenAI returns the ephemeral secret under `value`. The regular API key
    # remains only in this backend process and is never sent to the frontend.
    ephemeral_secret = data.get("value")
    if not ephemeral_secret:
        raise HTTPException(status_code=502, detail="OpenAI không trả về client secret.")

    return {
        "client_secret": ephemeral_secret,
        "expires_at": data.get("expires_at"),
        "model": TRANSLATION_MODEL,
        "target_language": "vi",
        "source_language": "en",
        "capture_mode": capture_mode,
    }


@app.post("/api/transcription-session")
async def create_source_transcription_session(request: Request) -> dict[str, Any]:
    """Create an ephemeral, dedicated English speech-to-text session."""
    try:
        request_data = await request.json()
    except Exception:
        request_data = {}
    capture_mode = request_data.get("capture_mode", "microphone") if isinstance(request_data, dict) else "microphone"
    if capture_mode not in {"computer", "microphone", "both"}:
        raise HTTPException(status_code=400, detail="capture_mode phải là computer, microphone hoặc both.")
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="Chưa cấu hình OPENAI_API_KEY trong backend/.env.")

    # The transcription session has its own schema. `languages` is supported
    # here for gpt-live-transcribe; it is deliberately NOT added to the
    # /realtime/translations client-secret payload that rejected `language`.
    payload = {
        "expires_after": {"anchor": "created_at", "seconds": 600},
        "session": {
            "type": "transcription",
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "transcription": {
                        "model": SOURCE_TRANSCRIPTION_MODEL,
                        "languages": ["en"],
                        "prompt": (
                            "An English-language university lecture. Transcribe spoken English verbatim. "
                            "Preserve technical terms, acronyms, names, numbers, and sentence boundaries. "
                            "Do not translate, summarize, or invent words."
                        ),
                        "delay": "low",
                    },
                    # gpt-live-transcribe uses client-side turn commits rather
                    # than server VAD; the browser commits on silence or every 5s.
                    "turn_detection": None,
                }
            },
        },
    }
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=8.0)) as client:
            response = await client.post(
                REALTIME_TRANSCRIPTION_SECRETS_URL,
                headers={"Authorization": f"Bearer {OPENAI_API_KEY}", "Content-Type": "application/json"},
                json=payload,
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail="OpenAI tạo phiên nhận diện tiếng Anh quá thời gian chờ.") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Không kết nối được tới OpenAI Realtime Transcription.") from exc

    try:
        data = response.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="OpenAI trả về dữ liệu phiên nhận diện không hợp lệ.") from exc
    if response.status_code >= 400:
        error_data = data.get("error", {}) if isinstance(data, dict) else {}
        message = error_data.get("message") or "OpenAI không thể tạo phiên nhận diện tiếng Anh."
        raise HTTPException(status_code=502, detail=message)
    ephemeral_secret = data.get("value")
    if not ephemeral_secret:
        raise HTTPException(status_code=502, detail="OpenAI không trả về client secret cho phiên nhận diện tiếng Anh.")
    return {
        "client_secret": ephemeral_secret,
        "expires_at": data.get("expires_at"),
        "model": SOURCE_TRANSCRIPTION_MODEL,
        "languages": ["en"],
        "capture_mode": capture_mode,
    }

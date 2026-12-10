import os
import jwt
from fastapi import Depends, FastAPI, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

JWT_SECRET = os.environ["JWT_SECRET"]
APP_ID = os.environ["APP_ID"]  # Must match the meta server's APP_ID (`iss`)

app = FastAPI()
bearer = HTTPBearer()


def verify_token(expected_purpose: str):
    def _dep(creds: HTTPAuthorizationCredentials = Depends(bearer)) -> dict:
        try:
            payload = jwt.decode(
                creds.credentials, JWT_SECRET, algorithms=["HS256"], issuer=APP_ID
            )
        except jwt.PyJWTError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        if payload.get("purpose") != expected_purpose:
            raise HTTPException(status_code=401, detail="Wrong token purpose")
        return payload

    return _dep


@app.get("/api/game/whoami")
def whoami(user: dict = Depends(verify_token("access"))):
    return {"user_id": user["sub"], "username": user["username"]}


@app.post("/api/game/join")
def join_match(match: dict = Depends(verify_token("match"))):
    return {
        "user_id": match["sub"],
        "match_id": match["match_id"],
        "seat": match["seat"],
        "host": match["host"],
        "players": match["players"],
        "settings": match["settings"],
    }

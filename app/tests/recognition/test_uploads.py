import asyncio
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool
from sqlalchemy.schema import CreateSchema, DropSchema

from auth.dependencies import get_current_user
from core.config import now, settings
from core.db import Base, get_gastronom_engine
from core.store import Store
from invoices.models import Invoice
from recognition import service, storage
from recognition.models import InvoiceUpload
from recognition.worker import UploadQueue
from tests.fakes import invoice_payload, signed_in_user
from tests.recognition.helpers import image_bytes, model_response, upstream_error

ROOT = "/stores/gastronom/invoice-uploads"
KEY = "64422991-45f7-49b0-917b-19da44fd6e43"
URL = f"{ROOT}/{KEY}"
SAVED = {
    "id": KEY,
    "version": 1,
    "photos": ["image_1.png"],
    "status": "filling",
    "retries": 0,
    "retry_at": None,
    "error": None,
    "invoice_id": None,
    "summary": None,
}


@pytest.fixture
async def queue(
    test_app: FastAPI,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[UploadQueue]:
    schema = f"upload_test_{uuid4().hex}"
    engine = create_async_engine(
        url=settings.database_url,
        connect_args={"server_settings": {"search_path": schema}},
        poolclass=NullPool,
    )
    monkeypatch.setattr(
        target=storage,
        name="INVOICES_DIR",
        value=tmp_path,
    )
    monkeypatch.setattr(
        target=settings,
        name="openai_api_token",
        value=SecretStr(
            secret_value="test",
        ),
    )
    test_app.dependency_overrides[get_gastronom_engine] = lambda: engine
    try:
        async with engine.begin() as connection:
            await connection.execute(
                statement=CreateSchema(
                    name=schema,
                ),
            )
            await connection.run_sync(
                fn=Base.metadata.create_all,
            )
        yield UploadQueue(
            store=Store.GASTRONOM,
            engine=engine,
        )
    finally:
        async with engine.begin() as connection:
            await connection.execute(
                statement=DropSchema(
                    name=schema,
                    cascade=True,
                    if_exists=True,
                ),
            )
        await engine.dispose()


@pytest.fixture
def saved(client: TestClient, queue: UploadQueue) -> dict[str, Any]:
    response = client.put(
        url=URL,
        params={"version": 0, "account": 1},
        files={"files": ("test.png", image_bytes(), "image/png")},
    )
    assert response.status_code == 200, response.text
    return response.json()


class TestSavedUploads:
    def test_reload_recovers_images_before_recognition(
        self,
        client: TestClient,
        saved: dict[str, Any],
    ) -> None:
        response = client.get(
            url=ROOT,
        )
        preview = client.get(
            url=f"{URL}/photos/image_1.png",
        )

        assert saved == SAVED
        assert response.status_code == 200
        assert response.json() == [SAVED]
        assert response.headers["cache-control"] == "private, no-store"
        assert preview.status_code == 200
        assert preview.headers["content-type"] == "image/jpeg"
        assert preview.headers["cache-control"] == "private, no-store"

    def test_resumed_initial_request_does_not_append_or_start_again(
        self,
        client: TestClient,
        saved: dict[str, Any],
        tmp_path: Path,
    ) -> None:
        response = client.put(
            url=URL,
            params={"version": 0, "account": 1, "start": True},
            files={"files": ("second.png", image_bytes(), "image/png")},
        )

        assert response.status_code == 200
        assert response.json() == SAVED
        assert not (tmp_path / "invoice_2").exists()

    def test_single_upload_starts_with_the_saved_pages_in_order(
        self,
        client: TestClient,
        queue: UploadQueue,
        tmp_path: Path,
    ) -> None:
        second = image_bytes(
            orientation=3,
        )

        response = client.put(
            url=URL,
            params={"version": 0, "account": 1, "start": True},
            files=[
                ("files", ("1.png", image_bytes(), "image/png")),
                ("files", ("2.png", second, "image/png")),
            ],
        )

        assert response.status_code == 200
        assert response.json() == {
            **SAVED,
            "photos": ["image_1.png", "image_2.png"],
            "status": "queued",
        }
        assert (tmp_path / "invoice_1" / "image_2.png").read_bytes() == second

    def test_can_edit_an_upload_and_remove_its_last_photo(
        self,
        client: TestClient,
        saved: dict[str, Any],
        tmp_path: Path,
    ) -> None:
        added = client.put(
            url=URL,
            params={"version": 1, "account": 1},
            files={"files": ("test.png", image_bytes(), "image/png")},
        )
        assert added.status_code == 200
        assert added.json() == {
            **SAVED,
            "version": 2,
            "photos": ["image_1.png", "image_2.png"],
        }
        removed = client.delete(
            url=URL,
            params={"version": 2, "photo": "image_1.png"},
        )
        assert removed.status_code == 204
        assert not (tmp_path / "invoice_1" / "image_1.png").exists()

        removed = client.delete(
            url=URL,
            params={"version": 3, "photo": "image_2.png"},
        )
        response = client.get(
            url=ROOT,
        )

        assert removed.status_code == 204
        assert response.status_code == 200
        assert response.json() == []
        assert not (tmp_path / "invoice_1" / "image_2.png").exists()

    @pytest.mark.parametrize(
        argnames=("method", "path"),
        argvalues=[
            ("GET", "/photos/image_1.png"),
            ("POST", "/start"),
            ("DELETE", ""),
            ("PUT", ""),
        ],
    )
    def test_another_user_cannot_access_an_upload(
        self,
        test_app: FastAPI,
        client: TestClient,
        saved: dict[str, Any],
        method: str,
        path: str,
    ) -> None:
        other = signed_in_user()
        other.id = 2
        test_app.dependency_overrides[get_current_user] = lambda: other

        listing = client.get(
            url=ROOT,
        )
        response = client.request(
            method=method,
            url=f"{URL}{path}",
            params={"version": 1, "account": 2},
            files={"files": ("photo.png", image_bytes(), "image/png")}
            if method == "PUT"
            else None,
        )

        assert listing.status_code == 200
        assert listing.json() == []
        assert response.status_code == 404
        assert response.json() == {"detail": "Загрузка не найдена"}

    def test_does_not_restore_local_files_to_a_different_login(
        self,
        client: TestClient,
        queue: UploadQueue,
    ) -> None:
        response = client.put(
            url=URL,
            params={"version": 0, "account": 2},
            files={"files": ("image.png", image_bytes(), "image/png")},
        )

        assert response.status_code == 409
        assert response.json() == {"detail": "Аккаунт изменился. Обновите страницу"}

    def test_an_old_tab_cannot_load_another_accounts_queue(
        self,
        client: TestClient,
        saved: dict[str, Any],
    ) -> None:
        response = client.get(
            url=ROOT,
            params={"account": 2},
        )

        assert response.status_code == 409
        assert response.json() == {"detail": "Аккаунт изменился. Обновите страницу"}

    def test_two_tabs_cannot_enqueue_the_same_version(
        self,
        client: TestClient,
        saved: dict[str, Any],
    ) -> None:
        first = client.post(
            url=f"{URL}/start?version=1",
        )

        second = client.post(
            url=f"{URL}/start?version=1",
        )

        assert first.status_code == 200
        assert first.json() == {**SAVED, "version": 2, "status": "queued"}
        assert second.status_code == 409
        assert second.json() == {
            "detail": "Загрузка уже изменилась. Проверьте её состояние"
        }


class TestUploadQueue:
    async def test_persistent_failure_and_manual_retry_use_the_same_files(
        self,
        client: TestClient,
        queue: UploadQueue,
        saved: dict[str, Any],
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
    ) -> None:
        api = Mock()
        api.responses.create = AsyncMock(
            side_effect=upstream_error(
                code=503,
            ),
        )
        monkeypatch.setattr(
            target=service,
            name="client",
            value=lambda: api,
        )
        monkeypatch.setattr(
            target=service,
            name="sleep",
            value=AsyncMock(),
        )
        client.post(
            url=f"{URL}/start?version=1",
        )
        first = await queue.claim()
        assert first is not None

        await queue.process(
            job=first,
        )
        response = client.get(
            url=ROOT,
        )

        assert api.responses.create.await_count == 4
        assert response.status_code == 200
        assert response.json() == [
            {
                **SAVED,
                "version": 4,
                "status": "failed",
                "retries": 3,
                "error": "Сервис распознавания вернул ошибку 503",
            },
        ]
        assert await queue.claim() is None

        api.responses.create = AsyncMock(
            return_value=model_response(),
        )
        retry = client.post(
            url=f"{URL}/start?version=4",
        )
        assert retry.status_code == 200
        assert retry.json() == {**SAVED, "version": 5, "status": "queued"}
        second = await queue.claim()
        assert second is not None
        await queue.process(
            job=second,
        )

        completed = client.get(
            url=ROOT,
        )
        assert completed.status_code == 200
        assert completed.json() == [
            {
                **SAVED,
                "version": 7,
                "status": "done",
                "invoice_id": 1,
                "summary": {
                    "invoice_number": None,
                    "invoice_date": None,
                    "supplier": None,
                    "lines": 0,
                    "cost_total": "0",
                },
            },
        ]
        assert not (tmp_path / "invoice_2").exists()
        cleared = client.delete(
            url=f"{URL}?version=7",
        )
        assert cleared.status_code == 204
        assert (tmp_path / "invoice_1" / "image_1.png").read_bytes() == image_bytes()

    async def test_concurrent_workers_and_stale_results_create_one_draft(
        self,
        client: TestClient,
        queue: UploadQueue,
        saved: dict[str, Any],
    ) -> None:
        client.post(
            url=f"{URL}/start?version=1",
        )
        first, other = await asyncio.gather(
            queue.claim(),
            queue.claim(),
        )
        assert (first is None) != (other is None)
        stale = first or other
        assert stale is not None
        async with queue.sessions.begin() as session:
            await session.execute(
                statement=update(
                    InvoiceUpload,
                ).values(
                    lease_until=now(),
                ),
            )

        resumed = await queue.claim()
        assert resumed is not None
        await queue.complete(
            job=stale,
            extracted=invoice_payload(),
        )
        await queue.complete(
            job=resumed,
            extracted=invoice_payload(),
        )
        await queue.complete(
            job=resumed,
            extracted=invoice_payload(),
        )

        async with queue.sessions() as session:
            count = await session.scalar(
                statement=select(
                    func.count(),
                ).select_from(
                    Invoice,
                ),
            )
        assert count == 1
        response = client.get(
            url=ROOT,
        )
        assert response.status_code == 200
        assert response.json() == [
            {
                **SAVED,
                "version": 5,
                "status": "done",
                "invoice_id": 1,
                "summary": {
                    "invoice_number": "00042/А",
                    "invoice_date": "12-08-2026",
                    "supplier": "ООО «Поставщик»",
                    "lines": 2,
                    "cost_total": "155.00",
                },
            },
        ]

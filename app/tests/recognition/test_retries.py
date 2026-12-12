from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock, call

import httpx2
import pytest
from openai import APIConnectionError, APIStatusError

from recognition import service
from recognition.service import inspect_images
from tests.recognition.helpers import crop_call, model_response, upstream_error


@pytest.fixture
def upstream(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    api = Mock()
    api.responses.create = AsyncMock()
    monkeypatch.setattr(
        target=service,
        name="client",
        value=Mock(
            return_value=api,
        ),
    )
    return api.responses.create


@pytest.fixture
def pause(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    sleep = AsyncMock()
    monkeypatch.setattr(
        target=service,
        name="sleep",
        value=sleep,
    )
    return sleep


class TestInspectImages:
    async def test_retries_only_the_failed_round(
        self,
        upstream: AsyncMock,
        pause: AsyncMock,
        archived: dict[str, Any],
    ) -> None:
        upstream.side_effect = [
            model_response(
                calls=[
                    crop_call(
                        call_id="detail",
                    ),
                ],
            ),
            upstream_error(
                code=503,
            ),
            model_response(),
        ]
        notify = AsyncMock()

        response = await inspect_images(
            images=[],
            directory=Path(
                "unused",
            ),
            on_retry=notify,
        )

        assert response.status == "completed"
        assert upstream.await_count == 3
        assert upstream.await_args_list[1] == upstream.await_args_list[2]
        assert archived["trace.json"]["usage"]["total_tokens"] == 300
        pause.assert_awaited_once_with(
            delay=3,
        )
        notify.assert_awaited_once()
        assert notify.await_args is not None
        assert notify.await_args.args[0] == 1

    async def test_stops_after_three_retries(
        self,
        upstream: AsyncMock,
        pause: AsyncMock,
        archived: dict[str, Any],
    ) -> None:
        upstream.side_effect = upstream_error(
            code=503,
        )

        with pytest.raises(
            expected_exception=APIStatusError,
        ):
            await inspect_images(
                images=[],
                directory=Path(
                    "unused",
                ),
            )

        assert upstream.await_count == 4
        assert pause.await_args_list == [
            call(
                delay=3,
            ),
            call(
                delay=10,
            ),
            call(
                delay=30,
            ),
        ]

    @pytest.mark.parametrize(
        argnames="code",
        argvalues=[400, 401, 403, 422],
    )
    async def test_permanent_error_is_not_retried(
        self,
        code: int,
        upstream: AsyncMock,
        pause: AsyncMock,
        archived: dict[str, Any],
    ) -> None:
        upstream.side_effect = upstream_error(
            code=code,
        )

        with pytest.raises(
            expected_exception=APIStatusError,
        ):
            await inspect_images(
                images=[],
                directory=Path(
                    "unused",
                ),
            )

        upstream.assert_awaited_once()
        pause.assert_not_awaited()

    async def test_respects_retry_after_and_recovers_from_connection_loss(
        self,
        upstream: AsyncMock,
        pause: AsyncMock,
        archived: dict[str, Any],
    ) -> None:
        upstream.side_effect = [
            upstream_error(
                code=429,
                headers={"Retry-After": "25"},
            ),
            APIConnectionError(
                request=httpx2.Request(
                    method="POST",
                    url="https://test.invalid/",
                ),
            ),
            model_response(),
        ]

        response = await inspect_images(
            images=[],
            directory=Path(
                "unused",
            ),
        )

        assert response.status == "completed"
        assert pause.await_args_list == [
            call(
                delay=25,
            ),
            call(
                delay=10,
            ),
        ]

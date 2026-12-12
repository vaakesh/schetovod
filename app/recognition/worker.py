import asyncio
import logging
from datetime import datetime, timedelta

from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
from openai import APIConnectionError, APIStatusError, OpenAIError
from pydantic import JsonValue, ValidationError
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from core.config import now, settings
from core.db import get_gastronom_engine, get_meat_engine
from core.enums import UploadStatus
from core.schema_types import format_invoice_date
from core.store import Store
from invoices.drafts import InvoiceDraftService
from invoices.extraction import InvoiceExtraction
from invoices.repository import InvoiceRepository
from products.repository import ProductRepository
from recognition.models import InvoiceUpload
from recognition.service import extract_invoice
from recognition.storage import load_images, store_directory
from suppliers.repository import SupplierRepository

logger = logging.getLogger(
    name="uvicorn.error",
)
MAX_RUNNING = 3
LEASE = timedelta(
    seconds=60,
)


def failure_message(error: Exception) -> str:
    # upstream errors may contain credentials, document text or proxy details
    cause = error.__cause__
    if isinstance(
        cause,
        APIStatusError,
    ):
        if cause.status_code in {401, 403}:
            return "Сервис распознавания отклонил доступ. Обратитесь к администратору"
        return f"Сервис распознавания вернул ошибку {cause.status_code}"
    if isinstance(
        cause,
        (APIConnectionError, TimeoutError),
    ):
        return "Не удалось дождаться ответа сервиса распознавания"
    if isinstance(
        error,
        ValidationError,
    ):
        return "Не удалось проверить данные накладной. Попробуйте ещё раз"
    if (
        isinstance(
            error,
            HTTPException,
        )
        and error.status_code in {422, 503}
        and not isinstance(
            cause,
            OpenAIError,
        )
    ):
        return error.detail
    if isinstance(
        error,
        FileNotFoundError,
    ):
        return "Не удалось найти сохранённое фото. Замените его в карточке"
    return "Не удалось распознать накладную. Попробуйте ещё раз"


class UploadQueue:
    def __init__(self, store: Store, engine: AsyncEngine) -> None:
        self.store = store
        self.sessions = async_sessionmaker(
            bind=engine,
            expire_on_commit=False,
        )

    async def claim(self) -> InvoiceUpload | None:
        async with self.sessions.begin() as session:
            row = await session.scalar(
                statement=select(
                    InvoiceUpload,
                )
                .where(
                    or_(
                        InvoiceUpload.status == UploadStatus.QUEUED,
                        and_(
                            InvoiceUpload.status == UploadStatus.PROCESSING,
                            InvoiceUpload.lease_until <= now(),
                        ),
                    ),
                )
                .order_by(
                    InvoiceUpload.created_at,
                    InvoiceUpload.id,
                )
                .limit(
                    limit=1,
                )
                .with_for_update(
                    skip_locked=True,
                ),
            )
            if row:
                row.status = UploadStatus.PROCESSING
                row.version += 1
                row.lease_until = now() + LEASE
                row.retry_at = None
                row.retries = 0
            return row

    async def _active(
        self,
        session: AsyncSession,
        job: InvoiceUpload,
    ) -> InvoiceUpload | None:
        # a worker which lost its lease cannot complete the new worker's job
        return await session.scalar(
            statement=select(
                InvoiceUpload,
            )
            .where(
                InvoiceUpload.id == job.id,
                InvoiceUpload.version == job.version,
                InvoiceUpload.status == UploadStatus.PROCESSING,
            )
            .with_for_update(),
        )

    async def _recognize(self, job: InvoiceUpload) -> dict[str, JsonValue]:
        if not settings.openai_api_token.get_secret_value():
            raise HTTPException(
                status_code=503,
                detail="Распознавание по фото отключено. Обратитесь к администратору",
            )

        async def notify(retries: int, retry_at: datetime) -> None:
            async with self.sessions.begin() as session:
                row = await self._active(
                    session=session,
                    job=job,
                )
                if row is not None:
                    row.retries = retries
                    row.retry_at = retry_at

        directory = (
            store_directory(
                store=self.store,
            )
            / job.directory
        )
        return await extract_invoice(
            images=await run_in_threadpool(
                func=load_images,
                directory=directory,
                photos=job.photos,
            ),
            store=self.store,
            directory=directory,
            on_retry=notify,
        )

    async def complete(
        self, job: InvoiceUpload, extracted: dict[str, JsonValue]
    ) -> None:
        invoice = InvoiceExtraction.model_validate(
            obj=extracted,
        )
        async with self.sessions.begin() as session:
            row = await self._active(
                session=session,
                job=job,
            )
            if row is None:
                return
            service = InvoiceDraftService(
                invoices=InvoiceRepository(
                    session=session,
                ),
                suppliers=SupplierRepository(
                    session=session,
                ),
                products=ProductRepository(
                    session=session,
                ),
            )
            draft = await service.prepare_invoice(
                invoice=invoice,
                extracted=extracted,
            )
            row.invoice_id = draft.id
            row.summary = {
                "supplier": draft.supplier.name
                if draft.supplier
                else invoice.supplier.name,
                "invoice_number": invoice.invoice_number,
                "invoice_date": format_invoice_date(
                    value=invoice.invoice_date,
                )
                if invoice.invoice_date
                else None,
                "lines": len(
                    draft.lines,
                ),
                "cost_total": str(
                    draft.totals.cost_total,
                )
                if draft.totals.cost_total is not None
                else None,
            }
            row.status = UploadStatus.DONE
            row.version += 1
            row.lease_until = None
            row.retry_at = None

    async def process(self, job: InvoiceUpload) -> None:
        # release the connection between heartbeats, even on a long request to OpenAI
        task = asyncio.create_task(
            coro=self._recognize(
                job=job,
            ),
        )
        try:
            while not task.done():
                done, _ = await asyncio.wait(
                    fs={task},
                    timeout=LEASE.total_seconds() / 3,
                )
                if not done:
                    async with self.sessions.begin() as session:
                        row = await self._active(
                            session=session,
                            job=job,
                        )
                        if row is None:
                            return
                        row.lease_until = now() + LEASE
            await self.complete(
                job=job,
                extracted=task.result(),
            )
        except Exception as error:  # noqa: BLE001 - record failures without logging upstream secrets
            reason = failure_message(
                error=error,
            )
            logger.warning(
                msg=f"invoice upload {job.id}: {reason}",
            )
            async with self.sessions.begin() as session:
                row = await self._active(
                    session=session,
                    job=job,
                )
                if row is not None:
                    row.status = UploadStatus.FAILED
                    row.version += 1
                    row.lease_until = None
                    row.retry_at = None
                    row.error = reason
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(
                    task,
                    return_exceptions=True,
                )


async def work(queues: list[UploadQueue], wakeup: asyncio.Event) -> None:
    while True:
        wakeup.clear()
        for queue in queues:
            try:
                job = await queue.claim()
                if job is not None:
                    await queue.process(
                        job=job,
                    )
                    queues.reverse()
                    break
            except Exception:
                logger.exception(
                    msg=f"could not process uploads for {queue.store}",
                )
        else:
            # also discover work after a restart or a missed wakeup
            try:
                await asyncio.wait_for(
                    fut=wakeup.wait(),
                    timeout=15,
                )
            except TimeoutError:
                pass


async def run_uploads(wakeup: asyncio.Event) -> None:
    queues = [
        UploadQueue(
            store=Store.GASTRONOM,
            engine=get_gastronom_engine(),
        ),
        UploadQueue(
            store=Store.MEAT,
            engine=get_meat_engine(),
        ),
    ]
    async with asyncio.TaskGroup() as group:
        for _ in range(
            MAX_RUNNING,
        ):
            group.create_task(
                coro=work(
                    queues=queues.copy(),
                    wakeup=wakeup,
                ),
            )

from typing import Annotated
from uuid import UUID

from fastapi import Depends
from sqlalchemy import or_, select
from sqlalchemy.dialects.postgresql import insert

from core.db import SessionDep
from core.enums import InvoiceStatus, UploadStatus
from invoices.models import Invoice
from recognition.models import InvoiceUpload


class UploadRepository:
    def __init__(
        self,
        session: SessionDep,
    ) -> None:
        self.session = session

    async def list_visible(self, user_id: int) -> list[InvoiceUpload]:
        rows = await self.session.scalars(
            statement=select(
                InvoiceUpload,
            )
            .outerjoin(
                target=Invoice,
                onclause=Invoice.id == InvoiceUpload.invoice_id,
            )
            .where(
                InvoiceUpload.user_id == user_id,
                InvoiceUpload.status != UploadStatus.DISMISSED,
                or_(
                    InvoiceUpload.invoice_id.is_(
                        other=None,
                    ),
                    Invoice.status == InvoiceStatus.DRAFT,
                ),
            )
            .order_by(
                InvoiceUpload.created_at,
                InvoiceUpload.id,
            ),
        )
        return list(
            rows,
        )

    async def get(
        self,
        upload_id: UUID,
        user_id: int,
        lock: bool,
    ) -> InvoiceUpload | None:
        query = select(
            InvoiceUpload,
        ).where(
            InvoiceUpload.id == upload_id,
            InvoiceUpload.user_id == user_id,
            InvoiceUpload.status != UploadStatus.DISMISSED,
        )
        if lock:
            query = query.with_for_update()
        return await self.session.scalar(
            statement=query,
        )

    async def reserve(
        self,
        upload_id: UUID,
        user_id: int,
    ) -> InvoiceUpload | None:
        # only the winning request writes files, the others read its committed state
        return await self.session.scalar(
            statement=insert(
                InvoiceUpload,
            )
            .values(
                id=upload_id,
                user_id=user_id,
                photos=[],
                directory="",
            )
            .on_conflict_do_nothing()
            .returning(
                InvoiceUpload,
            ),
        )

    async def commit(self) -> None:
        await self.session.commit()


UploadRepositoryDep = Annotated[
    UploadRepository,
    Depends(
        dependency=UploadRepository,
    ),
]

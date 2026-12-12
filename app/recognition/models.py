from uuid import UUID

from sqlalchemy import ForeignKey, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from core.db import Base
from core.db_types import BigInt, DateTimeTz, upload_status_enum
from core.enums import UploadStatus


class InvoiceUpload(Base):
    __tablename__ = "invoice_uploads"

    # the browser reuses this key if the first response is lost
    id: Mapped[UUID] = mapped_column(
        primary_key=True,
        nullable=False,
    )
    # both stores authenticate against users in the gastronom database
    user_id: Mapped[BigInt] = mapped_column(
        nullable=False,
        index=True,
    )
    directory: Mapped[str] = mapped_column(
        nullable=False,
    )
    photos: Mapped[list[str]] = mapped_column(
        JSONB,
        nullable=False,
    )
    status: Mapped[UploadStatus] = mapped_column(
        upload_status_enum,
        nullable=False,
        default=UploadStatus.FILLING,
        server_default=UploadStatus.FILLING,
        index=True,
    )
    version: Mapped[int] = mapped_column(
        nullable=False,
        default=1,
        server_default="1",
    )
    created_at: Mapped[DateTimeTz] = mapped_column(
        nullable=False,
        default=func.now(),
        server_default=func.now(),
    )
    lease_until: Mapped[DateTimeTz | None] = mapped_column(
        nullable=True,
    )
    retries: Mapped[int] = mapped_column(
        nullable=False,
        default=0,
        server_default="0",
    )
    retry_at: Mapped[DateTimeTz | None] = mapped_column(
        nullable=True,
    )
    error: Mapped[str | None] = mapped_column(
        nullable=True,
    )
    invoice_id: Mapped[BigInt | None] = mapped_column(
        ForeignKey(
            column="invoices.id",
        ),
        nullable=True,
        unique=True,
    )
    summary: Mapped[dict | None] = mapped_column(
        JSONB(
            none_as_null=True,
        ),
        nullable=True,
    )

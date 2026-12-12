"""save invoice uploads per account

Revision ID: 33123083d8d8
Revises: 07b83937d50b
Create Date: 2026-12-12 06:38:30.297923

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "33123083d8d8"
down_revision: str | Sequence[str] | None = "07b83937d50b"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "invoice_uploads",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("directory", sa.String(), nullable=False),
        sa.Column("photos", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "status",
            sa.Enum(
                "filling",
                "queued",
                "processing",
                "failed",
                "done",
                "dismissed",
                name="upload_status",
                native_enum=False,
                create_constraint=True,
            ),
            server_default="filling",
            nullable=False,
        ),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("lease_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("retries", sa.Integer(), server_default="0", nullable=False),
        sa.Column("retry_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("error", sa.String(), nullable=True),
        sa.Column("invoice_id", sa.BigInteger(), nullable=True),
        sa.Column(
            "summary",
            postgresql.JSONB(none_as_null=True, astext_type=sa.Text()),
            nullable=True,
        ),
        sa.ForeignKeyConstraint(
            ["invoice_id"],
            ["invoices.id"],
            name=op.f("invoice_uploads_invoice_id_fkey"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("invoice_uploads_pkey")),
        sa.UniqueConstraint("invoice_id", name=op.f("invoice_uploads_invoice_id_key")),
    )
    op.create_index(
        op.f("invoice_uploads_status_idx"), "invoice_uploads", ["status"], unique=False
    )
    op.create_index(
        op.f("invoice_uploads_user_id_idx"),
        "invoice_uploads",
        ["user_id"],
        unique=False,
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f("invoice_uploads_user_id_idx"), table_name="invoice_uploads")
    op.drop_index(op.f("invoice_uploads_status_idx"), table_name="invoice_uploads")
    op.drop_table("invoice_uploads")

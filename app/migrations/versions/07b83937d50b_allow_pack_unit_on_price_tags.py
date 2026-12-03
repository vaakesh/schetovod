"""allow pack unit on price tags

Revision ID: 07b83937d50b
Revises: a765726bb3b0
Create Date: 2026-12-03 22:14:02.380312

"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "07b83937d50b"
down_revision: str | Sequence[str] | None = "a765726bb3b0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.drop_constraint(
        constraint_name="price_tag_unit",
        table_name="price_tags",
        type_="check",
    )
    op.create_check_constraint(
        constraint_name="price_tag_unit",
        table_name="price_tags",
        condition="unit IN ('piece', 'weight', 'pack')",
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_constraint(
        constraint_name="price_tag_unit",
        table_name="price_tags",
        type_="check",
    )
    op.create_check_constraint(
        constraint_name="price_tag_unit",
        table_name="price_tags",
        condition="unit IN ('piece', 'weight')",
    )

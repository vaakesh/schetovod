from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import (
    APIRouter,
    File,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from pydantic import BaseModel

from core.enums import UploadStatus
from core.schema_types import InvoiceDate
from recognition.images import read_images
from recognition.models import InvoiceUpload
from recognition.uploads import UploadServiceDep

router = APIRouter(
    prefix="/invoice-uploads",
)


class DraftSummary(BaseModel):
    supplier: str | None
    invoice_number: str | None
    invoice_date: InvoiceDate | None
    lines: int
    cost_total: str | None


class UploadState(BaseModel):
    id: UUID
    version: int
    photos: list[str]
    status: UploadStatus
    retries: int
    retry_at: datetime | None
    error: str | None
    invoice_id: int | None
    summary: DraftSummary | None


def check_account(service: UploadServiceDep, account: int) -> None:
    # another tab may have changed the login since these photos were selected
    if account != service.user_id:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Аккаунт изменился. Обновите страницу",
        )


@router.get(
    path="",
    response_model=list[UploadState],
)
async def list_uploads(
    service: UploadServiceDep,
    response: Response,
    account: int | None = None,
) -> list[InvoiceUpload]:
    if account is not None:
        check_account(
            service=service,
            account=account,
        )
    response.headers["Cache-Control"] = "private, no-store"
    return await service.list_uploads()


@router.put(
    path="/{upload_id}",
    response_model=UploadState,
)
async def add_photos(
    upload_id: UUID,
    version: Annotated[
        int,
        Query(
            ge=0,
        ),
    ],
    files: Annotated[
        list[UploadFile],
        File(),
    ],
    service: UploadServiceDep,
    request: Request,
    account: int,
    start: bool = False,
) -> InvoiceUpload:
    check_account(
        service=service,
        account=account,
    )
    upload = await service.add_photos(
        upload_id=upload_id,
        version=version,
        images=await read_images(
            files=files,
        ),
        start=start,
    )
    if start:
        request.app.state.upload_wakeup.set()
    return upload


@router.post(
    path="/{upload_id}/start",
    response_model=UploadState,
)
async def start_recognition(
    upload_id: UUID,
    version: int,
    service: UploadServiceDep,
    request: Request,
) -> InvoiceUpload:
    upload = await service.enqueue(
        upload_id=upload_id,
        version=version,
    )
    request.app.state.upload_wakeup.set()
    return upload


@router.get(
    path="/{upload_id}/photos/{photo}",
)
async def preview(
    upload_id: UUID,
    photo: str,
    service: UploadServiceDep,
) -> Response:
    return Response(
        content=await service.preview(
            upload_id=upload_id,
            photo=photo,
        ),
        media_type="image/jpeg",
        headers={"Cache-Control": "private, no-store"},
    )


@router.delete(
    path="/{upload_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def remove_upload(
    upload_id: UUID,
    version: int,
    service: UploadServiceDep,
    photo: str | None = None,
) -> None:
    await service.remove(
        upload_id=upload_id,
        version=version,
        photo=photo,
    )

from typing import Annotated
from uuid import UUID

from fastapi import Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from PIL import Image

from auth.dependencies import CurrentUser
from core.enums import UploadStatus
from core.store import StoreDep
from recognition.images import UploadedImage
from recognition.models import InvoiceUpload
from recognition.repository import UploadRepositoryDep
from recognition.storage import append_images, new_directory, store_directory, thumbnail


def missing_upload() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Загрузка не найдена",
    )


class UploadService:
    def __init__(
        self,
        uploads: UploadRepositoryDep,
        user: CurrentUser,
        store: StoreDep,
    ) -> None:
        self.uploads = uploads
        self.user_id = user.id
        self.store = store
        self.root = store_directory(
            store=store,
        )

    async def list_uploads(self) -> list[InvoiceUpload]:
        return await self.uploads.list_visible(
            user_id=self.user_id,
        )

    async def _owned(
        self,
        upload_id: UUID,
        version: int | None = None,
        allow_done: bool = False,
    ) -> InvoiceUpload:
        row = await self.uploads.get(
            upload_id=upload_id,
            user_id=self.user_id,
            lock=version is not None,
        )
        if row is None:
            raise missing_upload()
        if version is not None:
            if row.version != version or (
                row.status not in {UploadStatus.FILLING, UploadStatus.FAILED}
                and not (allow_done and row.status == UploadStatus.DONE)
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Загрузка уже изменилась. Проверьте её состояние",
                )
            row.version += 1
        return row

    async def _save(
        self,
        row: InvoiceUpload,
        start: bool,
    ) -> InvoiceUpload:
        row.error = None
        row.retries = 0
        row.retry_at = None
        row.status = UploadStatus.QUEUED if start else UploadStatus.FILLING
        await self.uploads.commit()
        return row

    async def add_photos(
        self,
        upload_id: UUID,
        version: int,
        images: list[UploadedImage],
        start: bool,
    ) -> InvoiceUpload:
        if version == 0:
            row = await self.uploads.reserve(
                upload_id=upload_id,
                user_id=self.user_id,
            )
            if row is None:
                return await self._owned(
                    upload_id=upload_id,
                )
            directory = await run_in_threadpool(
                func=new_directory,
                store=self.store,
            )
            row.directory = directory.name
        else:
            row = await self._owned(
                upload_id=upload_id,
                version=version,
            )
        row.photos = await run_in_threadpool(
            func=append_images,
            directory=self.root / row.directory,
            photos=row.photos,
            images=images,
        )
        return await self._save(
            row=row,
            start=start,
        )

    async def enqueue(self, upload_id: UUID, version: int) -> InvoiceUpload:
        row = await self._owned(
            upload_id=upload_id,
            version=version,
        )
        return await self._save(
            row=row,
            start=True,
        )

    async def preview(self, upload_id: UUID, photo: str) -> bytes:
        row = await self._owned(
            upload_id=upload_id,
        )
        if photo not in row.photos:
            raise missing_upload()
        try:
            return await run_in_threadpool(
                func=thumbnail,
                path=self.root / row.directory / photo,
            )
        except (OSError, ValueError, Image.DecompressionBombError) as error:
            raise missing_upload() from error

    async def remove(
        self,
        upload_id: UUID,
        version: int,
        photo: str | None,
    ) -> None:
        row = await self._owned(
            upload_id=upload_id,
            version=version,
            allow_done=photo is None,
        )
        if photo is not None and photo not in row.photos:
            raise missing_upload()
        removed = [photo] if photo is not None else row.photos
        keep_archive = row.status == UploadStatus.DONE
        row.photos = [name for name in row.photos if name not in removed]
        if row.photos:
            await self._save(
                row=row,
                start=False,
            )
        else:
            row.status = UploadStatus.DISMISSED
            await self.uploads.commit()

        # never remove the archive of an invoice that reached the draft list
        if not keep_archive:
            for name in removed:
                await run_in_threadpool(
                    func=(self.root / row.directory / name).unlink,
                    missing_ok=True,
                )


UploadServiceDep = Annotated[
    UploadService,
    Depends(
        dependency=UploadService,
    ),
]

import json
from io import BytesIO
from pathlib import Path
from typing import Any

from fastapi import HTTPException, status
from PIL import Image, ImageOps

from core.config import REPO_ROOT
from core.store import Store
from recognition.images import IMAGE_TYPES, MAX_IMAGES, MAX_PAGE_PIXELS, UploadedImage

INVOICES_DIR = REPO_ROOT / "invoices"
MEDIA_TYPES = {suffix: mime for mime, suffix in IMAGE_TYPES.items()}
MAX_UPLOAD_BYTES = 95 * 1024 * 1024


def store_directory(store: Store) -> Path:
    return INVOICES_DIR / store if store is Store.MEAT else INVOICES_DIR


def new_directory(store: Store) -> Path:
    invoices_dir = store_directory(
        store=store,
    )
    try:
        invoices_dir.mkdir(
            parents=True,
            exist_ok=True,
        )
        last_number = 0
        for entry in invoices_dir.iterdir():
            if not entry.name.startswith(
                "invoice_",
            ):
                continue
            suffix = entry.name.removeprefix(
                "invoice_",
            )
            if suffix.isdecimal() and entry.is_dir():
                last_number = max(
                    last_number,
                    int(
                        suffix,
                    ),
                )
        while True:
            last_number += 1
            directory = invoices_dir / f"invoice_{last_number}"
            try:
                directory.mkdir(
                    exist_ok=False,
                )
                return directory
            except FileExistsError:
                # another upload reserved this number after the scan
                continue
    except OSError as error:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Не удалось создать новую папку для накладной",
        ) from error


def append_images(
    directory: Path,
    photos: list[str],
    images: list[UploadedImage],
) -> list[str]:
    if (
        len(
            photos,
        )
        + len(
            images,
        )
        > MAX_IMAGES
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"В накладной может быть до {MAX_IMAGES} фото",
        )
    saved: list[str] = []
    try:
        size = sum((directory / name).stat().st_size for name in photos) + sum(
            len(
                image.content,
            )
            for image in images
        )
        if size > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="Размер фото одной накладной превышает 95 МБ",
            )
        # keep the original page order even after a deletion
        last = max(
            (
                int(
                    path.stem[6:],
                )
                for path in directory.glob(
                    pattern="image_*.*",
                )
                if path.stem[6:].isdecimal()
            ),
            default=0,
        )
        for number, image in enumerate(
            iterable=images,
            start=last + 1,
        ):
            name = f"image_{number}{IMAGE_TYPES[image.media_type]}"
            with (directory / name).open(
                mode="xb",
            ) as file:
                saved.append(
                    name,
                )
                file.write(
                    image.content,
                )
    except OSError as error:
        for name in saved:
            (directory / name).unlink(
                missing_ok=True,
            )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Не удалось сохранить изображения накладной",
        ) from error
    return photos + saved


def save_images(images: list[UploadedImage], store: Store) -> Path:
    directory = new_directory(
        store=store,
    )
    append_images(
        directory=directory,
        photos=[],
        images=images,
    )
    return directory


def load_images(directory: Path, photos: list[str]) -> list[UploadedImage]:
    images = []
    for name in photos:
        path = directory / name
        images.append(
            UploadedImage(
                content=path.read_bytes(),
                media_type=MEDIA_TYPES[path.suffix],
            ),
        )
    return images


def thumbnail(path: Path) -> bytes:
    size = (180, 180)
    with Image.open(
        fp=path,
    ) as image:
        if image.width * image.height > MAX_PAGE_PIXELS:
            raise ValueError(
                "image exceeds pixel limit",
            )
        image.thumbnail(
            size=size,
        )
        preview = ImageOps.exif_transpose(
            image=image,
        ).convert(
            mode="RGB",
        )
        buffer = BytesIO()
        preview.save(
            fp=buffer,
            format="JPEG",
        )
        return buffer.getvalue()


def save_json(path: Path, value: Any) -> None:
    path.write_text(
        data=json.dumps(
            obj=value,
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

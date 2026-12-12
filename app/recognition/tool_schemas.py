from typing import Any

from openai.types.responses import ToolParam

from recognition.images import MAX_CROP_ROUNDS, MAX_CROPS, CropRequest

CROP_INSTRUCTIONS = f"""Обычно достаточно исходных фото. Сразу выдавай JSON, если
различаешь текст и границы столбцов, даже когда шрифт мелкий или лист повёрнут.
crop_image нужен только если без увеличения придётся пропустить видимое значение
или есть риск отнести его к другой ячейке. Не проверяй читаемые данные повторно.
Сначала просмотри все страницы. Запроси все нужные участки вместе за один раунд,
объединяя соседние строки. Второй раунд допустим только если первый фрагмент
не захватил нужную ячейку. Увеличение не восстановит стёртые знаки и не уточнит смысл смешанного заголовка. В таких случаях верни null без вызова инструмента.
Лимит на всю загрузку — {MAX_CROPS} фрагмента за {MAX_CROP_ROUNDS} раунда.
page — номер фото с 1. bbox — [лево, верх, право, низ] в шкале 0..1000 исходного
фото от верхнего левого угла. rotation — поворот фрагмента по часовой стрелке.
Фрагменты уточняют исходные строки. Не дублируй их в ответе."""

CROP_TOOL: ToolParam = {
    "type": "function",
    "name": "crop_image",
    "description": (
        "Inspect a region of an uploaded invoice at higher visual scale. "
        "Uses original pixels, adds 8% context padding, and optionally rotates "
        "clockwise. Coordinates always refer to the full upright page, not "
        "to a previous crop"
    ),
    "parameters": CropRequest.model_json_schema(),
    "strict": True,
}

NULLABLE_STRING: dict[str, Any] = {
    "type": [
        "string",
        "null",
    ],
}


def strict_object(properties: dict[str, Any]) -> dict[str, Any]:
    """structured outputs need every key required and no extra keys"""
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


# the schema accompanies the prompt, InvoiceExtraction checks the formats
EXTRACTION_SCHEMA = strict_object(
    properties={
        "supplier": strict_object(
            properties={
                "name": NULLABLE_STRING,
                "inn": NULLABLE_STRING,
            },
        ),
        "invoice_number": NULLABLE_STRING,
        "invoice_date": NULLABLE_STRING,
        "items": {
            "type": "array",
            "items": strict_object(
                properties={
                    "line_no": NULLABLE_STRING,
                    "name": NULLABLE_STRING,
                    "quantity": NULLABLE_STRING,
                    "unit": NULLABLE_STRING,
                    "base_price": NULLABLE_STRING,
                    "base_price_total": NULLABLE_STRING,
                    "cost_price": NULLABLE_STRING,
                    "cost_price_total": NULLABLE_STRING,
                    "vat_percent": NULLABLE_STRING,
                },
            ),
        },
        "totals": strict_object(
            properties={
                "base_total": NULLABLE_STRING,
                "cost_total": NULLABLE_STRING,
            },
        ),
    },
)

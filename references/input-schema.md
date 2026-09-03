# XLSX input contract

Use `.xlsx` only. Reject `.xls`, `.xlsm`, CSV, and TSV so workbook images and direct status write-back remain predictable.

## Product sheet selection

Inspect the first ten rows of every visible sheet. Normalize headers by trimming, lowercasing Latin text, and removing spaces, underscores, and punctuation. Select the sheet with the greatest number of recognized fields. If the best score is tied, stop and list the candidate sheets.

Required logical fields and recognized headers:

| Logical field | Accepted headers |
|---|---|
| `product_id` | `product_id`, `productid`, `sku`, `产品id`, `产品编号`, `商品id`, `商品编号` |
| `product_name` | `product_name`, `productname`, `name`, `产品名称`, `商品名称`, `品名` |
| `product_images` | `product_images`, `product_image`, `images`, `image`, `产品图片`, `商品图片`, `图片` |
| `product_info` | `product_info`, `product_description`, `description`, `产品信息`, `商品信息`, `产品描述`, `商品描述` |
| `selling_points` | `selling_points`, `sellingpoints`, `benefits`, `卖点`, `核心卖点`, `产品卖点` |
| `video_count` | `video_count`, `videocount`, `videos`, `视频数量`, `生成数量`, `视频数` |

All fields except `product_id` are required. If the ID column is absent, add `product_id`; if a row ID is blank, write a stable `ROW-000001`-style ID before external work. Reject duplicate IDs and non-positive or non-integer video counts.

Skip completely empty rows. Preserve original row numbers in the normalized batch.

## Images

Combine and deduplicate, in order:

1. Cell values: one path or URL per line, or a JSON string array.
2. Embedded images whose top-left anchor is in the recognized product-image column on the same product row.

Resolve relative paths from the workbook directory. Accept local `.png`, `.jpg`, `.jpeg`, and `.webp` files and HTTP/HTTPS URLs. Each local or embedded file must be at most 50 MiB. A product may contain at most 9 combined references. Prefer at least 3 coherent white-background angles when creating a synthetic product test. Extract embedded files under the batch directory; never alter the source image.

## Workbook write-back

Before the first mutation for a batch, create `<name>.backup-YYYYMMDD-HHMMSS.xlsx`. Refuse to write while a sibling `~$<name>.xlsx` lock file exists.

Append or update these columns on the product sheet:

- `AI视频批次`
- `AI视频目标数`
- `AI视频已完成`
- `AI视频总体状态`
- `AI视频输出目录`
- `AI视频更新时间`

Upsert task rows in `AI视频任务` by `task_key`. One row represents one video. Do not store API keys, authorization headers, base64, or signed download URLs.

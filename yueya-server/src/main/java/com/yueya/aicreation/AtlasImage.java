package com.yueya.aicreation;

import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.util.Base64;
import java.util.Locale;

/** 将供应商返回的图集统一为带有真实尺寸的可持久化图片。 */
final class AtlasImage {
    private static final int MAX_BYTES = 16 * 1024 * 1024;

    static AtlasResponse download(String url) throws IOException {
        URI uri = URI.create(url);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null)
            throw new IOException("invalid image URL");
        for (var address : InetAddress.getAllByName(uri.getHost())) {
            if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress()
                    || address.isSiteLocalAddress() || address.isMulticastAddress()
                    || (address.getAddress().length == 16 && (address.getAddress()[0] & 0xfe) == 0xfc))
                throw new IOException("invalid image host");
        }
        // 临时下载地址使用独立请求，不携带 API 密钥。
        var connection = (HttpURLConnection) uri.toURL().openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(30000);
        try {
            if (connection.getResponseCode() != 200 || connection.getContentLengthLong() > MAX_BYTES)
                throw new IOException("image unavailable");
            try (var stream = connection.getInputStream()) {
                return decode(stream.readNBytes(MAX_BYTES + 1));
            }
        } finally {
            connection.disconnect();
        }
    }

    static AtlasResponse fromBase64(String value) throws IOException {
        String base64 = value.startsWith("data:") ? value.substring(value.indexOf(',') + 1) : value;
        if (base64.length() > 4L * ((MAX_BYTES + 2) / 3)) throw new IOException("oversized image");
        return decode(Base64.getDecoder().decode(base64));
    }

    private static AtlasResponse decode(byte[] bytes) throws IOException {
        if (bytes.length > MAX_BYTES) throw new IOException("oversized image");
        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw new IOException("unknown image format");
            var reader = readers.next();
            try {
                reader.setInput(input);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                String format = reader.getFormatName().toLowerCase(Locale.ROOT);
                if (width <= 0 || height <= 0 || (long) width * height > 16777216
                        || !("png".equals(format) || "jpeg".equals(format))) throw new IOException("unsupported image");
                reader.read(0);
                String data = "data:image/" + format + ";base64," + Base64.getEncoder().encodeToString(bytes);
                return new AtlasResponse(data, width, height, false);
            } finally {
                reader.dispose();
            }
        }
    }
}

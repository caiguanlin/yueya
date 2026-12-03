package com.yueya.aicreation.dto;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Positive;

import java.util.List;
import java.util.Map;

public final class AiCreationDtos {

    private AiCreationDtos() {
    }

    public record ExpandRequest(
            @NotBlank(message = "topic 不能为空") String topic,
            String language,
            Integer branchCount, String modelConfigId) {
    }

    public record Branch(
            String title,
            List<String> items,
            String pattern,
            String role) {
    }

    public record ExpandResponse(
            String topic,
            String topicType,
            String patternTopic,
            List<Branch> branches) {
    }

    public record AtlasRequest(
            String topic,
            @NotEmpty(message = "labels 不能为空") List<String> labels,
            Integer width,
            Integer height,
            Integer cols,
            Integer rows, String modelConfigId) {
    }

    public record AtlasResponse(
            String imageDataUrl,
            int width,
            int height,
            boolean mock) {
    }

    public record OidRegion(
            int x,
            int y,
            int w,
            int h,
            int oidNumber,
            Integer priority,
            Boolean entry) {
    }

    public record OidOverlayRequest(
            @Min(value = 1, message = "width 必须大于 0")
            @Max(value = 20000, message = "width 不能超过 20000")
            int width,
            @Min(value = 1, message = "height 必须大于 0")
            @Max(value = 20000, message = "height 不能超过 20000")
            int height,
            String dpi,
            String dotSize,
            @NotEmpty(message = "regions 不能为空") List<OidRegion> regions) {
    }

    public record OidOverlayResponse(
            String imageDataUrl,
            int width,
            int height) {
    }

    public record ComposePdfRequest(
            @Positive(message = "pageWidthMm 必须大于 0") double pageWidthMm,
            @Positive(message = "pageHeightMm 必须大于 0") double pageHeightMm,
            @NotBlank(message = "imageDataUrl 不能为空") String imageDataUrl,
            String overlayDataUrl) {
    }

    public record ComposePdfResponse(String pdfBase64) {
    }

    public record TtsRequest(
            @NotBlank(message = "text 不能为空") String text,
            String voice,
            Double speed) {
    }

    public record TtsResponse(
            String audioDataUrl,
            boolean mock) {
    }

    public record TtsBatchItem(
            @NotBlank(message = "key 不能为空") String key,
            @NotBlank(message = "text 不能为空") String text) {
    }

    public record TtsBatchRequest(
            @NotEmpty(message = "items 不能为空") @Valid List<TtsBatchItem> items,
            String voice,
            Double speed) {
    }

    public record TtsBatchResponse(
            Map<String, String> audioMap,
            boolean mock) {
    }

    public record FileSaveResponse(
            String filename,
            String path,
            long size) {
    }
}

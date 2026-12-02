package com.yueya.aicreation;

import com.yueya.aicreation.dto.AiCreationDtos.AtlasRequest;
import com.yueya.aicreation.dto.AiCreationDtos.AtlasResponse;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ComposePdfResponse;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandRequest;
import com.yueya.aicreation.dto.AiCreationDtos.ExpandResponse;
import com.yueya.aicreation.dto.AiCreationDtos.FileSaveResponse;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayRequest;
import com.yueya.aicreation.dto.AiCreationDtos.OidOverlayResponse;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsBatchResponse;
import com.yueya.aicreation.dto.AiCreationDtos.TtsRequest;
import com.yueya.aicreation.dto.AiCreationDtos.TtsResponse;
import com.yueya.common.Result;
import com.yueya.common.UserContext;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 自制教辅（一词百练）AI 拓展、图集、OID 点层、PDF 合成、TTS 语音及项目文件存取接口。 */
@RestController
@RequestMapping("/api/ai-creation")
@RequiredArgsConstructor
public class AiCreationController {

    private final AiCreationService service;

    @PostMapping("/expand")
    public Result<ExpandResponse> expand(@Valid @RequestBody ExpandRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.expand(req));
    }

    @PostMapping("/atlas")
    public Result<AtlasResponse> atlas(@Valid @RequestBody AtlasRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.generateAtlas(req));
    }

    @PostMapping("/oid-overlay")
    public Result<OidOverlayResponse> oidOverlay(@Valid @RequestBody OidOverlayRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.renderOidOverlay(req));
    }

    @PostMapping("/compose-pdf")
    public Result<ComposePdfResponse> composePdf(@Valid @RequestBody ComposePdfRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.composePdf(req));
    }

    @PostMapping("/tts")
    public Result<TtsResponse> tts(@Valid @RequestBody TtsRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.tts(req));
    }

    @PostMapping("/tts/batch")
    public Result<TtsBatchResponse> ttsBatch(@Valid @RequestBody TtsBatchRequest req) {
        UserContext.requireUserId();
        return Result.ok(service.ttsBatch(req));
    }

    @PutMapping("/projects/{projectId}/files/{filename}")
    public Result<FileSaveResponse> putProjectFile(
            @PathVariable String projectId,
            @PathVariable String filename,
            @RequestBody byte[] body) {
        Long userId = UserContext.requireUserId();
        return Result.ok(service.saveProjectFile(userId, projectId, filename, body));
    }

    @GetMapping("/projects/{projectId}/files/{filename}")
    public ResponseEntity<byte[]> getProjectFile(
            @PathVariable String projectId,
            @PathVariable String filename) {
        Long userId = UserContext.requireUserId();
        byte[] bytes = service.readProjectFile(userId, projectId, filename);
        if (bytes == null) {
            return ResponseEntity.notFound().build();
        }
        MediaType mediaType = MediaType.parseMediaType(service.projectFileContentType(filename));
        return ResponseEntity.ok()
                .contentType(mediaType)
                .cacheControl(CacheControl.noCache())
                .body(bytes);
    }
}

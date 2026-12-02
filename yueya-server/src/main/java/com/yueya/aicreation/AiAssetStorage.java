package com.yueya.aicreation;

import com.yueya.aicreation.dto.AiCreationDtos.FileSaveResponse;
import com.yueya.common.BizException;
import com.yueya.config.AppProperties;
import com.yueya.storage.OssService;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 自制教辅项目文件存储：优先写入/读取 OSS（users/{userId}/ai-creation/{projectId}/{filename}），
 * OSS 未配置或不可达时平滑回退到本机目录（yueya.ai.local-storage-dir），确保离线可持久化与跨刷新恢复。
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class AiAssetStorage {

    private static final Pattern SAFE_PROJECT_ID = Pattern.compile("^[a-zA-Z0-9_-]{1,128}$");
    public static final Set<String> ALLOWED_FILENAMES = Set.of(
            "ai-cover.png",
            "ai-mapping.json",
            "ai-bundle.zip"
    );
    private static final Map<String, String> CONTENT_TYPES = Map.of(
            "ai-cover.png", "image/png",
            "ai-mapping.json", "application/json; charset=utf-8",
            "ai-bundle.zip", "application/zip"
    );

    private final OssService ossService;
    private final AppProperties props;

    public FileSaveResponse save(Long userId, String projectId, String filename, byte[] body) {
        validateProjectId(projectId);
        validateFilename(filename);
        if (body == null || body.length == 0) {
            throw new BizException("文件内容不能为空");
        }

        String contentType = contentTypeFor(filename);
        String ossKey = ossKey(userId, projectId, filename);
        if (isOssConfigured()) {
            try {
                ossService.putObject(ossKey, body, contentType);
                return new FileSaveResponse(filename, ossKey, body.length);
            } catch (Exception e) {
                log.warn("写入 OSS 失败，回退到本地存储 key={}: {}", ossKey, e.getMessage());
            }
        }

        Path localPath = resolveLocalPath(userId, projectId, filename);
        writeLocalFile(localPath, body);
        return new FileSaveResponse(filename, localPath.toString().replace('\\', '/'), body.length);
    }

    /** 读取文件字节，不存在返回 null。 */
    public byte[] read(Long userId, String projectId, String filename) {
        validateProjectId(projectId);
        validateFilename(filename);

        String ossKey = ossKey(userId, projectId, filename);
        if (isOssConfigured()) {
            try {
                byte[] bytes = ossService.getObject(ossKey);
                if (bytes != null) {
                    return bytes;
                }
            } catch (Exception e) {
                log.warn("读取 OSS 失败，尝试本地存储 key={}: {}", ossKey, e.getMessage());
            }
        }

        Path localPath = resolveLocalPath(userId, projectId, filename);
        if (!Files.isRegularFile(localPath)) {
            return null;
        }
        try {
            return Files.readAllBytes(localPath);
        } catch (IOException e) {
            throw new BizException(500, "读取项目文件失败: " + e.getMessage());
        }
    }

    public String contentTypeFor(String filename) {
        validateFilename(filename);
        return CONTENT_TYPES.get(filename);
    }

    public void validateProjectId(String projectId) {
        if (projectId == null || !SAFE_PROJECT_ID.matcher(projectId).matches()) {
            throw new BizException(400, "非法的项目标识");
        }
    }

    public void validateFilename(String filename) {
        if (filename == null || !ALLOWED_FILENAMES.contains(filename)) {
            throw new BizException(400, "不支持的项目文件名");
        }
    }

    private String ossKey(Long userId, String projectId, String filename) {
        return "users/" + userId + "/ai-creation/" + projectId + "/" + filename;
    }

    private boolean isOssConfigured() {
        return props.oss() != null && props.oss().configured();
    }

    private Path resolveLocalPath(Long userId, String projectId, String filename) {
        String configuredDir = props.ai() != null && props.ai().localStorageDir() != null
                && !props.ai().localStorageDir().isBlank()
                ? props.ai().localStorageDir()
                : "./data/ai-creation";
        Path root = Path.of(configuredDir).toAbsolutePath().normalize();
        Path target = root.resolve(String.valueOf(userId))
                .resolve(projectId)
                .resolve(filename)
                .normalize();
        if (!target.startsWith(root)) {
            throw new BizException(400, "非法文件路径");
        }
        return target;
    }

    private void writeLocalFile(Path target, byte[] body) {
        try {
            Files.createDirectories(target.getParent());
            Path tmp = target.resolveSibling(target.getFileName() + ".tmp." + System.nanoTime());
            Files.write(tmp, body);
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException atomicEx) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            throw new BizException(500, "保存项目文件失败: " + e.getMessage());
        }
    }
}

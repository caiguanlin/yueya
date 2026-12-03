package com.yueya.aimodel;

import com.yueya.common.Result;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import static com.yueya.aimodel.ModelConfig.*;

@RestController
@RequestMapping("/api")
@RequiredArgsConstructor
public class ModelController {
    private final ModelRegistry registry;

    @GetMapping("/ai-models")
    public Result<List<Option>> options() { return Result.ok(registry.options()); }

    @GetMapping("/ai-models/manage-access")
    public Result<Boolean> access() { return Result.ok(registry.canManage()); }

    @GetMapping("/admin/ai-models")
    public Result<Catalog> catalog() { return Result.ok(registry.catalog()); }

    @PostMapping("/admin/ai-providers")
    public Result<Void> createProvider(@Valid @RequestBody ProviderInput body) {
        registry.saveProvider(null, body);
        return Result.ok();
    }
    @PutMapping("/admin/ai-providers/{id}")
    public Result<Void> editProvider(@PathVariable String id, @Valid @RequestBody ProviderInput body) {
        registry.saveProvider(id, body);
        return Result.ok();
    }
    @DeleteMapping("/admin/ai-providers/{id}")
    public Result<Void> deleteProvider(@PathVariable String id) {
        registry.deleteProvider(id);
        return Result.ok();
    }
    @PostMapping("/admin/ai-models")
    public Result<Void> createModel(@Valid @RequestBody ModelInput body) {
        registry.saveModel(null, body);
        return Result.ok();
    }
    @PutMapping("/admin/ai-models/{id}")
    public Result<Void> editModel(@PathVariable String id, @Valid @RequestBody ModelInput body) {
        registry.saveModel(id, body);
        return Result.ok();
    }
    @DeleteMapping("/admin/ai-models/{id}")
    public Result<Void> deleteModel(@PathVariable String id) {
        registry.deleteModel(id);
        return Result.ok();
    }
}

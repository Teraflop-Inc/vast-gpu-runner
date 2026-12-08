"""Small real-GPU check: a CUDA matmul must match the CPU result."""
import time

import torch

assert torch.cuda.is_available(), "CUDA not available to PyTorch"
dev = torch.device("cuda")
print(f"torch {torch.__version__}, CUDA {torch.version.cuda}, {torch.cuda.get_device_name(0)}")
props = torch.cuda.get_device_properties(0)
print(f"VRAM {props.total_memory / 2**30:.1f} GiB, compute capability {props.major}.{props.minor}")

torch.manual_seed(0)
a = torch.randn(2048, 2048, dtype=torch.float64)
b = torch.randn(2048, 2048, dtype=torch.float64)
expected = a @ b
got = (a.to(dev) @ b.to(dev)).cpu()
err = (got - expected).abs().max().item()
assert err < 1e-8, f"GPU and CPU matmul differ by {err}"
print(f"float64 matmul matches CPU (max abs error {err:.2e})")

x = torch.randn(8192, 8192, device=dev, dtype=torch.float16)
torch.cuda.synchronize()
t = time.perf_counter()
for _ in range(20):
    x @ x
torch.cuda.synchronize()
secs = time.perf_counter() - t
print(f"fp16 matmul: {20 * 2 * 8192**3 / secs / 1e12:.1f} TFLOPS")
print("GPU smoke test passed")

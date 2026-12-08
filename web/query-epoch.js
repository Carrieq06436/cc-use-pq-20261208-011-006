// 筛选世代号：每次筛选条件变化都开启新一代。
// 慢网上旧一代的响应可能晚到，只有最新一代的结果允许写回当前目录。
export function createQueryEpoch() {
  let current = 0;
  return {
    begin() {
      return ++current;
    },
    latest() {
      return current;
    },
    valid(token) {
      return token === current;
    },
  };
}

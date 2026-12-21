// Tiny static server for the dashboard: npm run dashboard -> :4022
import express from "express";
const app = express();
app.use(express.static("."));
app.listen(4022, () => console.log("dashboard http://localhost:4022/web/"));

import { validateBody, validateParams, validateQuery } from "@/middleware/validate";
import { APIModule } from "../core/APIModule";
import {
  type CommentPageQuery,
  commentPageQuerySchema,
  CreateTodoCommentBody,
  createTodoCommentSchema,
  type DeleteCommentQuery,
  deleteCommentQuerySchema,
  TodoCommentByIdParams,
  todoCommentByIdSchema,
  UpdateTodoCommentBody,
  updateTodoCommentSchema,
} from "./schema/todo.comment.schema";
import { typedHandler } from "@/utils/typedHandler";
import { TypedRequest, TypedRequestBody, TypedRequestParams } from "../express/Express";
import type { Request, Response } from "express";
import { TodoCommentService } from "./TodoCommentService";
import { HttpError } from "@/utils/HttpError";
import {
  requirePermissions,
  requireTodoAccess,
  requireTodoCommentDeleteAccess,
  requireTodoCommentEditAccess,
  requireTodoCommentReadAccess,
} from "@/middleware/permissions";

export class TodoCommentAPI extends APIModule {
  private readonly todoCommentService: TodoCommentService;

  constructor() {
    super("todo-comment.api", "API Module for Todo Comment management", "/todo-comments");

    this.todoCommentService = this.dependsOn(TodoCommentService);
  }

  protected initializeRoutes(): void {
    // a comment can be written on every todo the user may see, not only on own ones: that makes a discussion
    const requireAccessToCommentedTodo = requireTodoAccess((req) => req.body?.commentRecord?.todoId);

    this.router.get("/", requirePermissions("todo-comments:read"), this.getAllTodoComments.bind(this));
    this.router.get(
      "/:commentId/replies",
      validateParams(todoCommentByIdSchema),
      validateQuery(commentPageQuerySchema),
      requirePermissions("todo-comments:read"),
      requireTodoCommentReadAccess(),
      typedHandler(this.getReplies.bind(this)),
    );
    this.router.get(
      "/:commentId",
      validateParams(todoCommentByIdSchema),
      requirePermissions("todo-comments:read"),
      // like the discussion and the replies: whoever may see the todo
      requireTodoCommentReadAccess(),
      typedHandler(this.getTodoCommentById.bind(this)),
    );
    this.router.post(
      "/",
      requirePermissions("todo-comments:create"),
      // the validation first: the access check relies on todoId being a valid uuid
      validateBody(createTodoCommentSchema),
      requireAccessToCommentedTodo,
      typedHandler(this.createTodoComment.bind(this)),
    );
    this.router.patch(
      "/:commentId",
      validateParams(todoCommentByIdSchema),
      requirePermissions("todo-comments:update"),
      // the author, and only while the todo is still visible to the author (e.g. not after leaving the list)
      requireTodoCommentEditAccess(),
      validateBody(updateTodoCommentSchema),
      typedHandler(this.updateTodoComment.bind(this)),
    );
    this.router.delete(
      "/:commentId",
      validateParams(todoCommentByIdSchema),
      // the access check depends on the scope
      validateQuery(deleteCommentQuerySchema),
      requirePermissions("todo-comments:delete"),
      // the author or the moderator of the discussion, a whole thread only the moderator
      requireTodoCommentDeleteAccess(),
      typedHandler(this.deleteTodoComment.bind(this)),
    );
  }

  private async getAllTodoComments(req: Request, res: Response) {
    const todoComments = await this.todoCommentService.getAllTodoCommentsForUser(req.user!.id);
    res.status(200).json(todoComments);
  }

  private async getTodoCommentById(req: TypedRequestParams<TodoCommentByIdParams>, res: Response) {
    const { commentId } = req.params;
    const todoComment = await this.todoCommentService.getTodoCommentById(commentId);
    // a removed comment is only a placeholder in its discussion, alone it is gone (its row still names the author)
    if (!todoComment || todoComment.deletedAt) throw HttpError.notFound();
    res.status(200).json(todoComment);
  }

  private async getReplies(req: TypedRequestParams<TodoCommentByIdParams>, res: Response) {
    const page = await this.todoCommentService.getRepliesPage(req.params.commentId, res.locals.query as CommentPageQuery);
    res.status(200).json(page);
  }

  private async createTodoComment(req: TypedRequestBody<CreateTodoCommentBody>, res: Response) {
    const { commentRecord } = req.body;

    // an invalid parent or mention is answered with 400 by the service (InvalidParentCommentError, InvalidMentionError)
    const todoComment = await this.todoCommentService.createTodoComment({
      ...commentRecord,
      userId: req.user!.id,
    });
    // deleted right after it was written
    if (!todoComment) throw HttpError.notFound();
    res.status(201).json(todoComment);
  }

  private async updateTodoComment(req: TypedRequest<TodoCommentByIdParams, UpdateTodoCommentBody>, res: Response) {
    const { commentId } = req.params;
    const { updates } = req.body;

    const todoComment = await this.todoCommentService.getTodoCommentById(commentId);
    if (!todoComment) throw HttpError.notFound();

    // an invalid mention is answered with 400 by the service (InvalidMentionError)
    const updatedTodoComment = await this.todoCommentService.updateTodoComment(commentId, updates);
    // deleted (or turned into a placeholder) after the access check
    if (!updatedTodoComment) throw HttpError.notFound();
    res.status(200).json(updatedTodoComment);
  }

  private async deleteTodoComment(req: TypedRequestParams<TodoCommentByIdParams>, res: Response) {
    const { commentId } = req.params;
    const { scope } = res.locals.query as DeleteCommentQuery;

    // deleted by someone else after the access check: 404 by the service (CommentNotFoundError)
    const removal =
      scope === "branch"
        ? await this.todoCommentService.removeBranch(commentId)
        : await this.todoCommentService.removeComment(commentId);
    res.status(200).json(removal);
  }
}

export default TodoCommentAPI;
